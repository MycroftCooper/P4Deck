use crate::domain::{ManualMergeChunk, ManualMergeFileSnapshot};
use sha2::{Digest, Sha256};
use similar::{DiffOp, TextDiff};
use std::{
    fs::OpenOptions,
    io::{Read, Write},
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
    time::UNIX_EPOCH,
};
use uuid::Uuid;

pub const MAX_MANUAL_MERGE_BYTES: u64 = 4 * 1024 * 1024;
pub const MAX_MANUAL_MERGE_LINES: usize = 100_000;

#[cfg(windows)]
#[allow(clippy::permissions_set_readonly_false)]
pub(crate) fn writable_permissions(permissions: &std::fs::Permissions) -> std::fs::Permissions {
    let mut writable = permissions.clone();
    writable.set_readonly(false);
    writable
}

#[cfg(unix)]
pub(crate) fn writable_permissions(permissions: &std::fs::Permissions) -> std::fs::Permissions {
    use std::os::unix::fs::PermissionsExt;

    std::fs::Permissions::from_mode(permissions.mode() | 0o200)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TextDocument {
    pub text: String,
    pub encoding: String,
    pub had_bom: bool,
    pub line_ending: String,
}

pub struct AtomicReplaceResult {
    pub backup_path: PathBuf,
    pub durability_confirmed: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MergeComputation {
    pub result: String,
    pub unresolved_blocks: usize,
    pub chunks: Vec<ManualMergeChunk>,
    pub engine: String,
    pub whitespace_mode: String,
}

#[derive(Clone, Debug)]
struct Hunk {
    start: usize,
    end: usize,
    replacement: Vec<String>,
}

pub fn sha256(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn ensure_regular_file(path: &Path) -> Result<std::fs::Metadata, String> {
    let metadata = std::fs::symlink_metadata(path)
        .map_err(|error| format!("Workspace file metadata cannot be read: {error}"))?;
    #[cfg(windows)]
    let is_reparse_point = {
        use std::os::windows::fs::MetadataExt;
        metadata.file_attributes()
            & windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT
            != 0
    };
    #[cfg(not(windows))]
    let is_reparse_point = false;
    if !metadata.is_file() || metadata.file_type().is_symlink() || is_reparse_point {
        return Err(
            "Manual merge requires a regular file; links and reparse points are blocked".into(),
        );
    }
    Ok(metadata)
}

pub fn secure_workspace_file(root: &str, candidate: &str) -> Result<PathBuf, String> {
    let root = std::fs::canonicalize(root)
        .map_err(|error| format!("Workspace root cannot be resolved: {error}"))?;
    ensure_regular_file(Path::new(candidate))?;
    let path = std::fs::canonicalize(candidate)
        .map_err(|error| format!("Workspace file cannot be resolved: {error}"))?;
    if !path.starts_with(&root) {
        return Err("The merge target is outside the active workspace root".into());
    }
    ensure_regular_file(&path)?;
    Ok(path)
}

pub fn snapshot(path: &Path) -> Result<(ManualMergeFileSnapshot, Vec<u8>), String> {
    let metadata = ensure_regular_file(path)?;
    if metadata.len() > MAX_MANUAL_MERGE_BYTES {
        return Err(format!(
            "Manual merge is limited to {} bytes",
            MAX_MANUAL_MERGE_BYTES
        ));
    }
    let mut file = OpenOptions::new()
        .read(true)
        .open(path)
        .map_err(|error| format!("Workspace file cannot be opened: {error}"))?;
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    (&mut file)
        .take(MAX_MANUAL_MERGE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("Workspace file cannot be read: {error}"))?;
    if bytes.len() as u64 > MAX_MANUAL_MERGE_BYTES {
        return Err(format!(
            "Manual merge is limited to {} bytes",
            MAX_MANUAL_MERGE_BYTES
        ));
    }
    let final_metadata = file
        .metadata()
        .map_err(|error| format!("Workspace file metadata cannot be rechecked: {error}"))?;
    if final_metadata.len() != bytes.len() as u64
        || final_metadata.len() != metadata.len()
        || final_metadata.modified().ok() != metadata.modified().ok()
    {
        return Err("Workspace file changed while its merge snapshot was being read".into());
    }
    let modified_ms = final_metadata
        .modified()
        .ok()
        .and_then(|value| value.duration_since(UNIX_EPOCH).ok())
        .map(|value| value.as_millis().min(i64::MAX as u128) as i64)
        .unwrap_or_default();
    Ok((
        ManualMergeFileSnapshot {
            size: final_metadata.len(),
            modified_ms,
            content_digest: sha256(&bytes),
        },
        bytes,
    ))
}

pub fn decode(bytes: &[u8]) -> Result<TextDocument, String> {
    let (text, encoding, had_bom) = if let Some(body) = bytes.strip_prefix(&[0xef, 0xbb, 0xbf]) {
        (
            String::from_utf8(body.to_vec()).map_err(|_| "Invalid UTF-8 after BOM")?,
            "UTF-8".to_owned(),
            true,
        )
    } else if let Some(body) = bytes.strip_prefix(&[0xff, 0xfe]) {
        if body.len() % 2 != 0 {
            return Err("Invalid UTF-16LE byte length".into());
        }
        let units = body
            .chunks_exact(2)
            .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
            .collect::<Vec<_>>();
        (
            String::from_utf16(&units).map_err(|_| "Invalid UTF-16LE text")?,
            "UTF-16LE".to_owned(),
            true,
        )
    } else if let Some(body) = bytes.strip_prefix(&[0xfe, 0xff]) {
        if body.len() % 2 != 0 {
            return Err("Invalid UTF-16BE byte length".into());
        }
        let units = body
            .chunks_exact(2)
            .map(|pair| u16::from_be_bytes([pair[0], pair[1]]))
            .collect::<Vec<_>>();
        (
            String::from_utf16(&units).map_err(|_| "Invalid UTF-16BE text")?,
            "UTF-16BE".to_owned(),
            true,
        )
    } else {
        (
            String::from_utf8(bytes.to_vec())
                .map_err(|_| "Text encoding is not safely identifiable as UTF-8 or BOM UTF-16")?,
            "UTF-8".to_owned(),
            false,
        )
    };
    if text.lines().count() > MAX_MANUAL_MERGE_LINES {
        return Err(format!(
            "Manual merge is limited to {MAX_MANUAL_MERGE_LINES} lines"
        ));
    }
    let crlf = text.matches("\r\n").count();
    let lf = text.matches('\n').count();
    let line_ending = if lf == 0 {
        "none"
    } else if crlf == lf {
        "CRLF"
    } else if crlf == 0 {
        "LF"
    } else {
        "mixed"
    };
    Ok(TextDocument {
        text,
        encoding,
        had_bom,
        line_ending: line_ending.into(),
    })
}

pub fn encode(text: &str, encoding: &str, had_bom: bool) -> Result<Vec<u8>, String> {
    match encoding {
        "UTF-8" => {
            let mut bytes = Vec::with_capacity(text.len() + usize::from(had_bom) * 3);
            if had_bom {
                bytes.extend_from_slice(&[0xef, 0xbb, 0xbf]);
            }
            bytes.extend_from_slice(text.as_bytes());
            Ok(bytes)
        }
        "UTF-16LE" | "UTF-16BE" => {
            let little = encoding == "UTF-16LE";
            let mut bytes = Vec::with_capacity(text.len() * 2 + 2);
            if had_bom {
                bytes.extend_from_slice(if little { &[0xff, 0xfe] } else { &[0xfe, 0xff] });
            }
            for unit in text.encode_utf16() {
                let encoded = if little {
                    unit.to_le_bytes()
                } else {
                    unit.to_be_bytes()
                };
                bytes.extend_from_slice(&encoded);
            }
            Ok(bytes)
        }
        _ => Err("Unsupported manual merge encoding".into()),
    }
}

fn normalized_lines(value: &str) -> Vec<String> {
    value
        .replace("\r\n", "\n")
        .split_inclusive('\n')
        .map(str::to_owned)
        .collect()
}

fn hunks(base: &[String], side: &[String]) -> Vec<Hunk> {
    let old = base.iter().map(String::as_str).collect::<Vec<_>>();
    let new = side.iter().map(String::as_str).collect::<Vec<_>>();
    TextDiff::from_slices(&old, &new)
        .ops()
        .iter()
        .filter_map(|operation| match operation {
            DiffOp::Equal { .. } => None,
            _ => {
                let old_range = operation.old_range();
                let new_range = operation.new_range();
                Some(Hunk {
                    start: old_range.start,
                    end: old_range.end,
                    replacement: side[new_range].to_vec(),
                })
            }
        })
        .collect()
}

fn variant(base: &[String], start: usize, end: usize, changes: &[Hunk]) -> Vec<String> {
    let mut output = Vec::new();
    let mut cursor = start;
    for change in changes {
        output.extend_from_slice(&base[cursor..change.start]);
        output.extend(change.replacement.clone());
        cursor = change.end;
    }
    output.extend_from_slice(&base[cursor..end]);
    output
}

pub fn normalize_whitespace_mode(mode: Option<&str>) -> &'static str {
    match mode.map(str::trim) {
        Some("ignoreWhitespaceChanges") | Some("-db") => "ignoreWhitespaceChanges",
        Some("ignoreAllWhitespace") | Some("-dw") => "ignoreAllWhitespace",
        Some("ignoreLineEndings") | Some("-dl") => "ignoreLineEndings",
        _ => "default",
    }
}

fn whitespace_flag(mode: &str) -> Option<&'static str> {
    match mode {
        "ignoreWhitespaceChanges" => Some("-db"),
        "ignoreAllWhitespace" => Some("-dw"),
        "ignoreLineEndings" => Some("-dl"),
        _ => None,
    }
}

fn count_lines(text: &str) -> usize {
    if text.is_empty() {
        0
    } else {
        text.split_inclusive('\n').count()
    }
}

#[derive(Clone, Debug)]
struct RawChunk {
    kind: &'static str,
    base: String,
    theirs: String,
    yours: String,
}

fn finalize_chunks(
    raw: Vec<RawChunk>,
    line_ending: &str,
) -> (String, usize, Vec<ManualMergeChunk>) {
    let mut chunks = Vec::with_capacity(raw.len());
    let mut output = String::new();
    let mut conflicts = 0usize;
    let mut base_line = 1usize;
    let mut theirs_line = 1usize;
    let mut yours_line = 1usize;

    for (idx, item) in raw.into_iter().enumerate() {
        let b_count = count_lines(&item.base);
        let t_count = count_lines(&item.theirs);
        let y_count = count_lines(&item.yours);
        let base_range = (base_line, base_line + b_count);
        let theirs_range = (theirs_line, theirs_line + t_count);
        let yours_range = (yours_line, yours_line + y_count);
        base_line += b_count;
        theirs_line += t_count;
        yours_line += y_count;

        match item.kind {
            "common" | "yours" | "both" => output.push_str(&item.yours),
            "theirs" => output.push_str(&item.theirs),
            "conflict" => {
                conflicts += 1;
                if !output.is_empty() && !output.ends_with('\n') {
                    output.push('\n');
                }
                output.push_str(&format!("<<<<<<< P4DECK YOURS:{conflicts}\n"));
                output.push_str(&item.yours);
                if !item.yours.is_empty() && !item.yours.ends_with('\n') {
                    output.push('\n');
                }
                output.push_str("======= P4DECK\n");
                output.push_str(&item.theirs);
                if !item.theirs.is_empty() && !item.theirs.ends_with('\n') {
                    output.push('\n');
                }
                output.push_str(&format!(">>>>>>> P4DECK THEIRS:{conflicts}\n"));
            }
            _ => output.push_str(&item.yours),
        }

        chunks.push(ManualMergeChunk {
            id: idx + 1,
            kind: item.kind.to_owned(),
            base: item.base,
            theirs: item.theirs,
            yours: item.yours,
            base_range,
            theirs_range,
            yours_range,
        });
    }

    if line_ending == "CRLF" {
        output = output.replace('\n', "\r\n");
    }
    (output, conflicts, chunks)
}

/// Parse the deterministic output stream of `p4 merge3 base theirs yours`.
/// `L1` is `theirs` (first leg) and `L2` is `yours` (second leg).
pub fn parse_p4_merge3_output(
    stdout: &str,
    base: &str,
    yours: &str,
    theirs: &str,
    line_ending: &str,
) -> Option<(String, usize, Vec<ManualMergeChunk>)> {
    let norm_base = base.replace("\r\n", "\n");
    let norm_yours = yours.replace("\r\n", "\n");
    let norm_theirs = theirs.replace("\r\n", "\n");
    let norm_out = stdout.replace("\r\n", "\n");

    #[derive(Clone, Copy, PartialEq, Eq)]
    enum Tag {
        All,
        BaseL2,
        L1,
        BaseL1,
        L2,
        BaseOnly,
        L1L2,
        BaseConflict,
        L1Conflict,
        L2Conflict,
    }

    fn parse_tag(line: &str) -> Option<Tag> {
        match line.trim_end_matches('\n') {
            ">>>> ALL" => Some(Tag::All),
            ">>>> BASE L2" => Some(Tag::BaseL2),
            ">>>> L1" => Some(Tag::L1),
            ">>>> BASE L1" => Some(Tag::BaseL1),
            ">>>> L2" => Some(Tag::L2),
            ">>>> BASE" => Some(Tag::BaseOnly),
            ">>>> L1 L2" => Some(Tag::L1L2),
            ">>>> BASE CONFLICT" => Some(Tag::BaseConflict),
            ">>>> L1 CONFLICT" => Some(Tag::L1Conflict),
            ">>>> L2 CONFLICT" => Some(Tag::L2Conflict),
            _ => None,
        }
    }

    fn split_inline_tag(line: &str) -> Option<(&str, Tag)> {
        for (marker, tag) in [
            (">>>> BASE CONFLICT", Tag::BaseConflict),
            (">>>> L1 CONFLICT", Tag::L1Conflict),
            (">>>> L2 CONFLICT", Tag::L2Conflict),
            (">>>> BASE L2", Tag::BaseL2),
            (">>>> BASE L1", Tag::BaseL1),
            (">>>> L1 L2", Tag::L1L2),
            (">>>> BASE", Tag::BaseOnly),
            (">>>> ALL", Tag::All),
            (">>>> L1", Tag::L1),
            (">>>> L2", Tag::L2),
        ] {
            if let Some(prefix) = line.trim_end_matches('\n').strip_suffix(marker) {
                if !prefix.is_empty() {
                    return Some((prefix, tag));
                }
            }
        }
        None
    }

    let mut segments: Vec<(Tag, String)> = vec![(Tag::All, String::new())];
    for line in norm_out.split_inclusive('\n') {
        if let Some(tag) = parse_tag(line) {
            segments.push((tag, String::new()));
        } else if let Some((prefix, tag)) = split_inline_tag(line) {
            segments.last_mut()?.1.push_str(prefix);
            segments.push((tag, String::new()));
        } else {
            segments.last_mut()?.1.push_str(line);
        }
    }

    let mut raw = Vec::new();
    let mut i = 0;
    while i < segments.len() {
        match segments[i].0 {
            Tag::All => {
                let text = &segments[i].1;
                if !text.is_empty() {
                    raw.push(RawChunk {
                        kind: "common",
                        base: text.clone(),
                        theirs: text.clone(),
                        yours: text.clone(),
                    });
                }
                i += 1;
            }
            Tag::BaseL2 => {
                if i + 1 >= segments.len() || segments[i + 1].0 != Tag::L1 {
                    return None;
                }
                let base_text = segments[i].1.clone();
                let theirs_text = segments[i + 1].1.clone();
                raw.push(RawChunk {
                    kind: "theirs",
                    base: base_text.clone(),
                    theirs: theirs_text,
                    yours: base_text,
                });
                i += 2;
            }
            Tag::BaseL1 => {
                if i + 1 >= segments.len() || segments[i + 1].0 != Tag::L2 {
                    return None;
                }
                let base_text = segments[i].1.clone();
                let yours_text = segments[i + 1].1.clone();
                raw.push(RawChunk {
                    kind: "yours",
                    base: base_text.clone(),
                    theirs: base_text,
                    yours: yours_text,
                });
                i += 2;
            }
            Tag::BaseOnly => {
                if i + 1 >= segments.len() || segments[i + 1].0 != Tag::L1L2 {
                    return None;
                }
                let base_text = segments[i].1.clone();
                let both_text = segments[i + 1].1.clone();
                raw.push(RawChunk {
                    kind: "both",
                    base: base_text,
                    theirs: both_text.clone(),
                    yours: both_text,
                });
                i += 2;
            }
            Tag::BaseConflict => {
                if i + 2 >= segments.len()
                    || segments[i + 1].0 != Tag::L1Conflict
                    || segments[i + 2].0 != Tag::L2Conflict
                {
                    return None;
                }
                raw.push(RawChunk {
                    kind: "conflict",
                    base: segments[i].1.clone(),
                    theirs: segments[i + 1].1.clone(),
                    yours: segments[i + 2].1.clone(),
                });
                i += 3;
            }
            _ => return None,
        }
    }

    // Reconstruct the three sides and verify fidelity when trailing newlines match.
    // Under -db/-dw/-dl, P4 may emit canonicalized lines from one side for common/both
    // chunks, so we slice the exact line ranges from the original normalized inputs.
    let mut b_cursor = 0usize;
    let mut t_cursor = 0usize;
    let mut y_cursor = 0usize;
    let b_lines: Vec<&str> = norm_base.split_inclusive('\n').collect();
    let t_lines: Vec<&str> = norm_theirs.split_inclusive('\n').collect();
    let y_lines: Vec<&str> = norm_yours.split_inclusive('\n').collect();

    for chunk in &mut raw {
        let bc = count_lines(&chunk.base);
        let tc = count_lines(&chunk.theirs);
        let yc = count_lines(&chunk.yours);
        if b_cursor + bc > b_lines.len()
            || t_cursor + tc > t_lines.len()
            || y_cursor + yc > y_lines.len()
        {
            return None;
        }
        chunk.base = b_lines[b_cursor..b_cursor + bc].concat();
        chunk.theirs = t_lines[t_cursor..t_cursor + tc].concat();
        chunk.yours = y_lines[y_cursor..y_cursor + yc].concat();
        b_cursor += bc;
        t_cursor += tc;
        y_cursor += yc;
    }
    if b_cursor != b_lines.len() || t_cursor != t_lines.len() || y_cursor != y_lines.len() {
        return None;
    }

    Some(finalize_chunks(raw, line_ending))
}

pub fn merge_chunks_fallback(
    base: &str,
    yours: &str,
    theirs: &str,
    line_ending: &str,
) -> (String, usize, Vec<ManualMergeChunk>) {
    let base_lines = normalized_lines(base);
    let yours_lines = normalized_lines(yours);
    let theirs_lines = normalized_lines(theirs);
    let yours_hunks = hunks(&base_lines, &yours_lines);
    let theirs_hunks = hunks(&base_lines, &theirs_lines);
    let mut yi = 0;
    let mut ti = 0;
    let mut cursor = 0;
    let mut raw = Vec::new();

    while yi < yours_hunks.len() || ti < theirs_hunks.len() {
        let next = yours_hunks
            .get(yi)
            .map(|h| h.start)
            .into_iter()
            .chain(theirs_hunks.get(ti).map(|h| h.start))
            .min()
            .unwrap();
        if cursor < next {
            let text = base_lines[cursor..next].concat();
            raw.push(RawChunk {
                kind: "common",
                base: text.clone(),
                theirs: text.clone(),
                yours: text,
            });
        }
        let start = next;
        let mut end = start;
        let y0 = yi;
        let t0 = ti;
        loop {
            let mut advanced = false;
            while let Some(change) = yours_hunks.get(yi) {
                if change.start > end {
                    break;
                }
                end = end.max(change.end);
                yi += 1;
                advanced = true;
            }
            while let Some(change) = theirs_hunks.get(ti) {
                if change.start > end {
                    break;
                }
                end = end.max(change.end);
                ti += 1;
                advanced = true;
            }
            if !advanced
                || (yours_hunks.get(yi).is_none_or(|h| h.start > end)
                    && theirs_hunks.get(ti).is_none_or(|h| h.start > end))
            {
                break;
            }
        }
        let base_variant = base_lines[start..end].to_vec();
        let yours_variant = variant(&base_lines, start, end, &yours_hunks[y0..yi]);
        let theirs_variant = variant(&base_lines, start, end, &theirs_hunks[t0..ti]);
        let kind = if yours_variant == theirs_variant {
            if yours_variant == base_variant {
                "common"
            } else {
                "both"
            }
        } else if yours_variant == base_variant {
            "theirs"
        } else if theirs_variant == base_variant {
            "yours"
        } else {
            "conflict"
        };
        raw.push(RawChunk {
            kind,
            base: base_variant.concat(),
            theirs: theirs_variant.concat(),
            yours: yours_variant.concat(),
        });
        cursor = end;
    }
    if cursor < base_lines.len() {
        let text = base_lines[cursor..].concat();
        raw.push(RawChunk {
            kind: "common",
            base: text.clone(),
            theirs: text.clone(),
            yours: text,
        });
    }
    finalize_chunks(raw, line_ending)
}

/// Runs offline `p4 merge3` on the three texts in `staging_dir` when a P4 CLI
/// binary is available, falling back to `merge_chunks_fallback` only if the
/// executable is unavailable or output cannot be parsed.
pub fn compute_merge_with_p4(
    p4_executable: Option<&Path>,
    staging_dir: &Path,
    base: &str,
    yours: &str,
    theirs: &str,
    line_ending: &str,
    whitespace_mode: Option<&str>,
) -> MergeComputation {
    let ws_mode = normalize_whitespace_mode(whitespace_mode);
    if let Some(exe) = p4_executable {
        if let Some((result, unresolved_blocks, chunks)) =
            try_run_p4_merge3(exe, staging_dir, base, yours, theirs, line_ending, ws_mode)
        {
            return MergeComputation {
                result,
                unresolved_blocks,
                chunks,
                engine: "p4-merge3".into(),
                whitespace_mode: ws_mode.into(),
            };
        }
    }
    let (result, unresolved_blocks, chunks) =
        merge_chunks_fallback(base, yours, theirs, line_ending);
    MergeComputation {
        result,
        unresolved_blocks,
        chunks,
        engine: "builtin-fallback".into(),
        whitespace_mode: ws_mode.into(),
    }
}

fn try_run_p4_merge3(
    exe: &Path,
    staging_dir: &Path,
    base: &str,
    yours: &str,
    theirs: &str,
    line_ending: &str,
    ws_mode: &str,
) -> Option<(String, usize, Vec<ManualMergeChunk>)> {
    let m_base = staging_dir.join("merge3-base.txt");
    let m_theirs = staging_dir.join("merge3-theirs.txt");
    let m_yours = staging_dir.join("merge3-yours.txt");
    std::fs::write(&m_base, base.replace("\r\n", "\n").as_bytes()).ok()?;
    std::fs::write(&m_theirs, theirs.replace("\r\n", "\n").as_bytes()).ok()?;
    std::fs::write(&m_yours, yours.replace("\r\n", "\n").as_bytes()).ok()?;

    let mut cmd = std::process::Command::new(exe);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    for name in [
        "P4CONFIG",
        "P4ENVIRO",
        "P4PORT",
        "P4USER",
        "P4CLIENT",
        "P4PASSWD",
        "P4TICKETS",
        "P4TRUST",
    ] {
        cmd.env_remove(name);
    }
    cmd.env("P4CHARSET", "none");
    cmd.arg("merge3");
    if let Some(flag) = whitespace_flag(ws_mode) {
        cmd.arg(flag);
    }
    cmd.arg(&m_base)
        .arg(&m_theirs)
        .arg(&m_yours)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd.spawn().ok()?;
    let mut stdout_pipe = child.stdout.take()?;
    let mut stderr_pipe = child.stderr.take()?;
    let stdout_handle = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = stdout_pipe.read_to_end(&mut buf);
        buf
    });
    let stderr_handle = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = stderr_pipe.read_to_end(&mut buf);
        buf
    });
    let deadline = std::time::Instant::now() + Duration::from_secs(8);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let stdout_bytes = stdout_handle.join().ok()?;
                let _ = stderr_handle.join();
                if !status.success() {
                    return None;
                }
                let stdout = String::from_utf8(stdout_bytes).ok()?;
                return parse_p4_merge3_output(&stdout, base, yours, theirs, line_ending);
            }
            Ok(None) if std::time::Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(10));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = stdout_handle.join();
                let _ = stderr_handle.join();
                return None;
            }
        }
    }
}

#[cfg(test)]
pub fn merge_text(base: &str, yours: &str, theirs: &str, line_ending: &str) -> (String, usize) {
    let (result, conflicts, _) = merge_chunks_fallback(base, yours, theirs, line_ending);
    (result, conflicts)
}

pub fn unresolved_blocks(text: &str) -> usize {
    text.match_indices("<<<<<<< P4DECK YOURS:").count()
}

pub fn has_conflict_marker(text: &str) -> bool {
    ["<<<<<<< P4DECK", "======= P4DECK", ">>>>>>> P4DECK"]
        .iter()
        .any(|marker| text.contains(marker))
}

pub fn atomic_replace_with_backup(
    path: &Path,
    bytes: &[u8],
) -> Result<AtomicReplaceResult, String> {
    atomic_replace_with_backup_impl(path, bytes, false)
}

fn atomic_replace_with_backup_impl(
    path: &Path,
    bytes: &[u8],
    fail_before_replace: bool,
) -> Result<AtomicReplaceResult, String> {
    let canonical = std::fs::canonicalize(path)
        .map_err(|error| format!("Merge target cannot be revalidated: {error}"))?;
    let target_metadata = ensure_regular_file(path)
        .map_err(|error| format!("Merge target cannot be revalidated: {error}"))?;
    let parent = path
        .parent()
        .ok_or("Merge target has no parent directory")?;
    let canonical_parent = std::fs::canonicalize(parent)
        .map_err(|error| format!("Merge target directory cannot be revalidated: {error}"))?;
    if canonical.parent() != Some(canonical_parent.as_path()) {
        return Err("Merge target changed through a symlink or junction before save".into());
    }
    let name = path
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or("file");
    let nonce = Uuid::new_v4();
    let temp = parent.join(format!(".{name}.p4deck-merge-{nonce}.tmp"));
    let backup = parent.join(format!(".{name}.p4deck-merge-backup-{nonce}"));
    let original_permissions = target_metadata.permissions();
    let prepare_result = (|| {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        std::fs::set_permissions(&temp, original_permissions.clone())?;
        if fail_before_replace {
            return Err(std::io::Error::other("injected atomic replace failure"));
        }
        #[cfg(windows)]
        {
            std::fs::set_permissions(path, writable_permissions(&original_permissions))?;
        }
        Ok::<(), std::io::Error>(())
    })();
    if let Err(error) = prepare_result {
        let _ = std::fs::set_permissions(path, original_permissions.clone());
        let _ = std::fs::remove_file(&temp);
        return Err(format!(
            "Atomic merge save failed; the original file was preserved: {error}"
        ));
    }
    if let Err(error) = atomic_replace(path, &temp, &backup) {
        let _ = std::fs::set_permissions(path, original_permissions);
        let _ = std::fs::remove_file(&temp);
        return Err(format!(
            "Atomic merge save failed; the original file was preserved: {error}"
        ));
    }
    Ok(AtomicReplaceResult {
        backup_path: backup,
        durability_confirmed: sync_parent(parent).is_ok(),
    })
}

#[cfg(windows)]
fn atomic_replace(path: &Path, temp: &Path, backup: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
    };
    fn wide(path: &Path) -> Vec<u16> {
        path.as_os_str().encode_wide().chain(Some(0)).collect()
    }
    if std::fs::hard_link(path, backup).is_err() {
        std::fs::copy(path, backup)?;
        std::fs::File::open(backup)?.sync_all()?;
    }
    let path = wide(path);
    let temp = wide(temp);
    let result = unsafe {
        MoveFileExW(
            temp.as_ptr(),
            path.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    };
    if result == 0 {
        Err(std::io::Error::last_os_error())
    } else {
        Ok(())
    }
}

#[cfg(not(windows))]
fn atomic_replace(path: &Path, temp: &Path, backup: &Path) -> std::io::Result<()> {
    std::fs::hard_link(path, backup)?;
    std::fs::rename(temp, path)
}

#[cfg(unix)]
fn sync_parent(parent: &Path) -> std::io::Result<()> {
    std::fs::File::open(parent)?.sync_all()
}

#[cfg(not(unix))]
fn sync_parent(_parent: &Path) -> std::io::Result<()> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_p4_merge3_stream_and_matches_real_p4_binary_when_available() {
        let base = "line1\nline2\nline3\nline4\nline5\n";
        let theirs = "line1\ntheirs2\nline3\nboth4\nConflictT\n";
        let yours = "line1\nline2\nyours3\nboth4\nConflictY\n";
        let synthetic_stream = concat!(
            "line1\n",
            ">>>> BASE L2\n",
            "line2\n",
            ">>>> L1\n",
            "theirs2\n",
            ">>>> ALL\n",
            ">>>> BASE CONFLICT\n",
            "line3\nline4\nline5\n",
            ">>>> L1 CONFLICT\n",
            "line3\n",
            ">>>> L2 CONFLICT\n",
            "yours3\n",
            ">>>> ALL\n",
            ">>>> BASE\n",
            ">>>> L1 L2\n",
            "both4\n",
            ">>>> ALL\n",
            ">>>> BASE CONFLICT\n",
            ">>>> L1 CONFLICT\n",
            "ConflictT\n",
            ">>>> L2 CONFLICT\n",
            "ConflictY\n",
        );
        let (merged, conflicts, chunks) =
            parse_p4_merge3_output(synthetic_stream, base, yours, theirs, "LF").unwrap();
        assert_eq!(conflicts, 2);
        assert_eq!(unresolved_blocks(&merged), 2);
        assert_eq!(
            chunks.iter().map(|c| c.kind.as_str()).collect::<Vec<_>>(),
            vec!["common", "theirs", "conflict", "both", "conflict"]
        );
        assert_eq!(chunks[0].base_range, (1, 2));
        assert_eq!(chunks[1].theirs, "theirs2\n");
        assert_eq!(chunks[3].yours, "both4\n");

        let fixture_p4 = Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .join(".local")
            .join("p4d-fixture")
            .join("bin")
            .join(if cfg!(windows) { "p4.exe" } else { "p4" });
        if fixture_p4.is_file() {
            let staging =
                std::env::temp_dir().join(format!("p4deck-merge3-unit-{}", Uuid::new_v4()));
            std::fs::create_dir_all(&staging).unwrap();
            let computed = compute_merge_with_p4(
                Some(&fixture_p4),
                &staging,
                base,
                yours,
                theirs,
                "LF",
                Some("default"),
            );
            assert_eq!(computed.engine, "p4-merge3");
            assert_eq!(computed.unresolved_blocks, 2);
            assert_eq!(computed.result, merged);
            assert_eq!(computed.chunks, chunks);

            // Verify -db whitespace ignore mode resolves whitespace-only change cleanly
            let ws_computed = compute_merge_with_p4(
                Some(&fixture_p4),
                &staging,
                "a\n  b\nc\n",
                "a\n  b\nc\n",
                "a\n    b\nc\n",
                "LF",
                Some("ignoreWhitespaceChanges"),
            );
            assert_eq!(ws_computed.engine, "p4-merge3");
            assert_eq!(ws_computed.unresolved_blocks, 0);
            std::fs::remove_dir_all(staging).unwrap();
        }
    }

    #[test]
    fn merges_no_single_and_multiple_conflicts_without_matching_duplicate_text() {
        assert_eq!(merge_text("a\n", "a\n", "b\n", "LF"), ("b\n".into(), 0));
        let (single, count) = merge_text("a\nb\nc\n", "a\ny\nc\n", "a\nt\nc\n", "LF");
        assert_eq!(count, 1);
        assert_eq!(unresolved_blocks(&single), 1);
        let (multiple, count) = merge_text(
            "same\na\nsame\nb\n",
            "same\ny\nsame\nz\n",
            "same\nt\nsame\nu\n",
            "LF",
        );
        assert_eq!(count, 2);
        assert_eq!(unresolved_blocks(&multiple), 2);
    }

    #[test]
    fn decodes_bom_unicode_and_rejects_invalid_data() {
        assert_eq!(
            decode(b"\xef\xbb\xbfhello\r\n").unwrap().line_ending,
            "CRLF"
        );
        assert_eq!(decode(b"a\r\nb\n").unwrap().line_ending, "mixed");
        let utf16 = encode("雪\n", "UTF-16LE", true).unwrap();
        assert_eq!(decode(&utf16).unwrap().text, "雪\n");
        assert!(decode(&[0xff, 0x00, 0xff]).is_err());
        assert!(decode("x\n".repeat(MAX_MANUAL_MERGE_LINES + 1).as_bytes()).is_err());
    }

    #[test]
    fn atomic_replace_keeps_a_recoverable_backup() {
        let root = std::env::temp_dir().join(format!("p4deck-merge-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let path = root.join("file.txt");
        std::fs::write(&path, b"old").unwrap();
        let mut permissions = std::fs::metadata(&path).unwrap().permissions();
        permissions.set_readonly(true);
        std::fs::set_permissions(&path, permissions).unwrap();
        let backup = atomic_replace_with_backup(&path, b"new").unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"new");
        assert_eq!(std::fs::read(&backup.backup_path).unwrap(), b"old");
        assert!(backup.durability_confirmed);
        let permissions = std::fs::metadata(&path).unwrap().permissions();
        std::fs::set_permissions(&path, writable_permissions(&permissions)).unwrap();
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn atomic_failure_preserves_original_and_cleans_temporary_file() {
        let root = std::env::temp_dir().join(format!("p4deck-merge-fail-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let path = root.join("file.txt");
        std::fs::write(&path, b"old").unwrap();
        assert!(atomic_replace_with_backup_impl(&path, b"new", true).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"old");
        assert_eq!(std::fs::read_dir(&root).unwrap().count(), 1);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn secure_path_rejects_workspace_escape_and_oversize() {
        let root = std::env::temp_dir().join(format!("p4deck-merge-root-{}", Uuid::new_v4()));
        let outside = std::env::temp_dir().join(format!("p4deck-merge-outside-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(&outside, b"outside").unwrap();
        assert!(secure_workspace_file(root.to_str().unwrap(), outside.to_str().unwrap()).is_err());
        let large = root.join("large.txt");
        let file = std::fs::File::create(&large).unwrap();
        file.set_len(MAX_MANUAL_MERGE_BYTES + 1).unwrap();
        assert!(snapshot(&large).is_err());
        std::fs::remove_dir_all(root).unwrap();
        std::fs::remove_file(outside).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn secure_path_rejects_symlink() {
        use std::os::unix::fs::symlink;
        let root = std::env::temp_dir().join(format!("p4deck-merge-link-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let target = root.join("target.txt");
        let link = root.join("link.txt");
        std::fs::write(&target, b"text").unwrap();
        symlink(&target, &link).unwrap();
        assert!(secure_workspace_file(root.to_str().unwrap(), link.to_str().unwrap()).is_err());
        std::fs::remove_dir_all(root).unwrap();
    }
}
