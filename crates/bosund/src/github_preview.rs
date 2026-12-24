//! Previews of a linked issue or pull request on GitHub, read with the user's `gh`
//! (`apps/bosund/src/github-preview`). A preview keeps what it read, so that all its pages show one state.

use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicI64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use chrono::Utc;
use serde_json::{json, Map, Value};

use crate::crypto::{b64u, random_bytes};
use crate::prs::{is_valid_pr_number, is_valid_repo, is_valid_sha, parse_iso_ms, run_cmd, GITHUB_HOST};
use crate::service::sha256_bytes_hex;

const PREVIEW_BYTES: usize = 96 * 1024;
const BODY_BYTES: usize = 16 * 1024;
const PATCH_BYTES: usize = 64 * 1024;
const SECTION_BYTES: usize = 2 * 1024 * 1024;
const SECTION_ROWS: usize = 200;
const PAGE_ROWS: usize = 25;
const CACHE_BYTES: usize = 64 * 1024 * 1024;
const SNAPSHOT_AGE_MS: i64 = 15 * 60_000;
const EXPIRY_LIMIT_MS: i64 = 90_000;
const REQUEST: Duration = Duration::from_secs(60);
const CALL: Duration = Duration::from_secs(20);
const MAX_ACTIVE: usize = 8;
const MAX_CLIENT_ACTIVE: usize = 2;

#[derive(Debug, PartialEq)]
pub(crate) struct Failure {
    pub code: &'static str,
    pub retry_at: Option<i64>,
}

impl From<&'static str> for Failure {
    fn from(code: &'static str) -> Self {
        Self { code, retry_at: None }
    }
}

type Result<T, E = Failure> = std::result::Result<T, E>;

fn fail<T>(code: &'static str) -> Result<T> {
    Err(code.into())
}

struct Section {
    rows: Vec<Value>,
    truncated: bool,
    fetched_at: i64,
    detailed_checks: bool,
    /// Where the pages start that were handed out.
    starts: Vec<usize>,
}

struct Snapshot {
    id: String,
    /// Client, thread, folder and target.
    key: String,
    credential: String,
    overview: Value,
    expires_at: i64,
    bytes: AtomicUsize,
    sections: tokio::sync::Mutex<HashMap<String, Section>>,
}

#[derive(Default)]
pub(crate) struct Previews {
    /// Oldest first.
    snapshots: Mutex<Vec<Arc<Snapshot>>>,
    active: Mutex<HashMap<String, usize>>,
    retry_at: AtomicI64,
}

struct Active<'a>(&'a Previews, &'a str);

impl Drop for Active<'_> {
    fn drop(&mut self) {
        let mut active = self.0.active.lock().unwrap();
        if let Some(count) = active.get_mut(self.1) {
            *count -= 1;
        }
        active.retain(|_, count| *count > 0);
    }
}

struct Target<'a> {
    kind: &'a str,
    repo: &'a str,
    number: u64,
}

struct Page<'a> {
    snapshot: &'a str,
    section: &'a str,
    cursor: Option<&'a str>,
    detailed_checks: bool,
}

fn now() -> i64 {
    Utc::now().timestamp_millis()
}

fn is_opaque(value: &str) -> bool {
    (1..=128).contains(&value.len()) && value.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn parse(body: &Value) -> Option<(Target<'_>, i64, Option<Page<'_>>)> {
    let text = |key: &str| body[key].as_str();
    let kind = text("kind").filter(|kind| matches!(*kind, "pr" | "issue"))?;
    let repo = text("repo").filter(|repo| is_valid_repo(repo))?;
    let number = body["number"].as_u64().filter(|number| is_valid_pr_number(*number))?;
    let target = Target { kind, repo, number };
    let expires_at = body["expiresAt"].as_i64()?;
    if text("op") == Some("github.preview") {
        return Some((target, expires_at, None));
    }
    let section = text("section")?;
    let known = matches!(section, "timeline" | "comments") || (kind == "pr" && matches!(section, "checks" | "reviews" | "files" | "diff"));
    let detailed_checks = match body.get("checkRowVersion") {
        None => false,
        Some(version) if version == 2 && section == "checks" => true,
        Some(_) => return None,
    };
    let cursor = match body.get("cursor")? {
        Value::Null => None,
        cursor => Some(cursor.as_str().filter(|cursor| is_opaque(cursor))?),
    };
    let snapshot = text("snapshot").filter(|snapshot| is_opaque(snapshot))?;
    known.then_some((target, expires_at, Some(Page { snapshot, section, cursor, detailed_checks })))
}

/// One request to GitHub after the other, within the time and size of one command.
struct Reader<'a> {
    previews: &'a Previews,
    cwd: &'a Path,
    until: Instant,
    expires_at: i64,
    bytes: usize,
}

struct Response {
    body: String,
    headers: HashMap<String, String>,
}

impl Reader<'_> {
    fn check(&self) -> Result<Duration> {
        if now() >= self.expires_at {
            return fail("expired");
        }
        let left = Duration::from_millis(u64::try_from(self.expires_at - now()).unwrap_or(0));
        match self.until.checked_duration_since(Instant::now()) {
            Some(until) if !until.is_zero() => Ok(CALL.min(until).min(left)),
            _ => fail("unavailable"),
        }
    }

    /// Stands for the signed-in account. The token itself is not kept.
    async fn credential(&self) -> Result<String> {
        let out = run_cmd("gh", &["auth", "token", "--hostname", GITHUB_HOST], self.cwd, self.check()?).await;
        if out.not_installed {
            return fail("gh_missing");
        }
        let token = out.stdout.trim();
        if out.status_code != Some(0) || token.is_empty() {
            return fail("gh_not_logged_in");
        }
        Ok(sha256_bytes_hex(token.as_bytes()))
    }

    fn throttle<T>(&self, headers: &HashMap<String, String>) -> Result<T> {
        let now = now();
        let number = |key: &str| headers.get(key).and_then(|value| value.parse::<i64>().ok());
        let after = number("retry-after").map(|seconds| now + seconds * 1000);
        let left = headers.get("x-ratelimit-remaining").is_none_or(|left| left == "0");
        let reset = number("x-ratelimit-reset").filter(|_| left).map(|at| at * 1000);
        let retry_at = after.max(reset).filter(|at| *at > now).unwrap_or(now + 60_000);
        self.previews.retry_at.store(retry_at, Ordering::Relaxed);
        Err(Failure { code: "rate_limited", retry_at: Some(retry_at) })
    }

    async fn api(&mut self, endpoint: &str, options: &[&str]) -> Result<Response> {
        let retry_at = self.previews.retry_at.load(Ordering::Relaxed);
        if now() < retry_at {
            return Err(Failure { code: "rate_limited", retry_at: Some(retry_at) });
        }
        let limit = self.check()?;
        let graphql = endpoint == "graphql";
        let mut args = vec!["api", "--hostname", GITHUB_HOST, "--include", "--method", if graphql { "POST" } else { "GET" }];
        args.extend(options);
        args.extend(["--", endpoint]);
        let out = run_cmd("gh", &args, self.cwd, limit).await;
        self.check()?;
        if out.not_installed {
            return fail("gh_missing");
        }
        if out.timed_out {
            return fail("unavailable");
        }
        let (status, headers, body) = split_response(&out.stdout);
        let stderr = out.stderr.to_lowercase();
        let failed = out.status_code != Some(0);
        let status = status.or_else(|| stderr.split("http ").nth(1)?.get(..3)?.parse().ok());
        let advertised = headers.get("x-ratelimit-remaining").is_some_and(|left| left == "0") || headers.contains_key("retry-after");
        let throttled = ["rate limit exceeded", "rate limit already exceeded", "secondary rate limit"];
        if status == Some(429) || ((status == Some(403) || failed) && advertised) || throttled.iter().any(|text| stderr.contains(text)) {
            return self.throttle(&headers);
        }
        let signed_out = ["not logged in", "gh auth login", "bad credentials"];
        if status == Some(401) || out.status_code == Some(4) || signed_out.iter().any(|text| stderr.contains(text)) {
            return fail("gh_not_logged_in");
        }
        if matches!(status, Some(403 | 404)) {
            return fail("github_no_access");
        }
        if status != Some(200) || (!graphql && failed) {
            return fail("unavailable");
        }
        self.bytes = self.bytes.checked_sub(body.len()).ok_or("too_large")?;
        Ok(Response { body: body.to_owned(), headers })
    }

    async fn summary(&mut self, target: &Target<'_>) -> Result<Value> {
        let pr = target.kind == "pr";
        let (field, more) = if pr {
            ("pullRequest", "isDraft baseRefName headRefName baseRefOid headRefOid additions deletions changedFiles")
        } else {
            ("issue", "")
        };
        let query = format!(
            "query=query($owner: String!, $repo: String!, $number: Int!) {{ repository(owner: $owner, name: $repo) {{ nameWithOwner \
             {field}(number: $number) {{ number title body state author {{ login }} createdAt updatedAt {more} }} }} }}"
        );
        let (owner, name) = target.repo.split_once('/').ok_or("invalid")?;
        let (owner, name, number) = (format!("owner={owner}"), format!("repo={name}"), format!("number={}", target.number));
        let options = ["--raw-field", &query, "--raw-field", &owner, "--raw-field", &name, "--field", &number];
        let raw = json_of(&self.api("graphql", &options).await?.body)?;
        let none = Vec::new();
        let errors = raw["errors"].as_array().unwrap_or(&none);
        if errors.iter().any(|error| error["type"] == "RATE_LIMITED") {
            return self.throttle(&HashMap::new());
        }
        let repository = &raw["data"]["repository"];
        let own = repository["nameWithOwner"].as_str().is_some_and(|name| name.eq_ignore_ascii_case(target.repo));
        if !own || errors.iter().any(|error| error["type"] == "FORBIDDEN") {
            return fail("github_no_access");
        }
        let info = &repository[field];
        if info.is_null() && errors.iter().all(|error| error["type"] == "NOT_FOUND" && error["path"] == json!(["repository", field])) {
            return fail("not_found");
        }
        let state = info["state"].as_str().unwrap_or_default().to_lowercase();
        let known = matches!(state.as_str(), "open" | "closed") || (pr && state == "merged");
        if !errors.is_empty() || info["number"] != target.number || !known {
            return fail("unavailable");
        }
        let mut summary = json!({
            "title": text(&info["title"])?,
            "state": state,
            "author": actor(&info["author"])?,
            "createdAt": timestamp(&info["createdAt"])?,
            "updatedAt": timestamp(&info["updatedAt"])?,
        });
        add_body(&mut summary, &info["body"])?;
        if pr {
            let sha = |key: &str| info[key].as_str().filter(|sha| is_valid_sha(sha)).ok_or("unavailable");
            let more = json!({
                "draft": info["isDraft"].as_bool().ok_or("unavailable")?,
                "baseBranch": text(&info["baseRefName"])?,
                "headBranch": text(&info["headRefName"])?,
                "baseSha": sha("baseRefOid")?,
                "headSha": sha("headRefOid")?,
                "additions": count(&info["additions"])?,
                "deletions": count(&info["deletions"])?,
                "changedFiles": count(&info["changedFiles"])?,
            });
            summary.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        }
        Ok(summary)
    }

    async fn list(&mut self, path: &str, page: usize, per_page: usize, key: Option<&str>) -> Result<(Vec<Value>, Option<bool>)> {
        let response = self.api(&format!("{path}?per_page={per_page}&page={page}"), &[]).await?;
        let mut data = json_of(&response.body)?;
        let items = match key {
            Some(key) => data[key].take(),
            None => data,
        };
        let Value::Array(items) = items else { return fail("unavailable") };
        if items.len() > per_page {
            return fail("unavailable");
        }
        Ok((items, has_next(response.headers.get("link").map(String::as_str), page)?))
    }

    /// Rows of all pages, and whether more were left out.
    async fn pages(
        &mut self,
        path: &str,
        limit: usize,
        key: Option<&str>,
        row: impl Fn(&Value) -> Result<Option<Value>>,
    ) -> Result<(Vec<Value>, bool)> {
        let mut rows = Vec::new();
        if limit == 0 {
            let (items, next) = self.list(path, 1, 1, key).await?;
            return Ok((rows, !items.is_empty() || next == Some(true)));
        }
        let last = limit.div_ceil(PAGE_ROWS);
        for page in 1..=last {
            let (items, next) = self.list(path, page, PAGE_ROWS, key).await?;
            for item in &items {
                rows.extend(row(item)?);
            }
            if rows.len() > limit {
                rows.truncate(limit);
                return Ok((rows, true));
            }
            if next != Some(true) && items.len() < PAGE_ROWS {
                return Ok((rows, false));
            }
            if page == last && next == Some(true) {
                return Ok((rows, true));
            }
        }
        // A full page without a link to the next one can still leave rows out.
        let (items, next) = self.list(path, last + 1, PAGE_ROWS, key).await?;
        Ok((rows, !items.is_empty() || next == Some(true)))
    }

    async fn section(&mut self, target: &Target<'_>, section: &str, summary: &Value, detailed: bool) -> Result<(Vec<Value>, bool)> {
        let root = format!("repos/{}", target.repo);
        let issue = format!("{root}/issues/{}", target.number);
        let pr = format!("{root}/pulls/{}", target.number);
        let head = summary["headSha"].as_str().unwrap_or_default();
        match section {
            "timeline" => self.pages(&format!("{issue}/timeline"), SECTION_ROWS, None, timeline_row).await,
            "comments" => {
                let (mut rows, mut truncated) =
                    self.pages(&format!("{issue}/comments"), SECTION_ROWS, None, |row| comment(row, "conversation")).await?;
                if target.kind == "pr" && rows.len() < SECTION_ROWS {
                    let left = SECTION_ROWS - rows.len();
                    let (reviews, more) = self.pages(&format!("{pr}/comments"), left, None, |row| comment(row, "review")).await?;
                    rows.extend(reviews);
                    rows.sort_by_key(|row| row["at"].as_i64());
                    truncated |= more;
                }
                Ok((rows, truncated))
            }
            "reviews" => self.pages(&format!("{pr}/reviews"), SECTION_ROWS, None, review).await,
            "files" => self.pages(&format!("{pr}/files"), SECTION_ROWS, None, file).await,
            "checks" => {
                let commit = format!("{root}/commits/{head}");
                let (mut rows, truncated) = self
                    .pages(&format!("{commit}/check-runs"), SECTION_ROWS, Some("check_runs"), |row| {
                        check_run(row, target.repo, head, detailed).map(Some)
                    })
                    .await?;
                if truncated && rows.len() == SECTION_ROWS {
                    return Ok((rows, truncated));
                }
                // The combined endpoint returns the latest status for each context.
                let left = SECTION_ROWS - rows.len();
                let (mut statuses, more) = self.pages(&format!("{commit}/status"), left, Some("statuses"), status).await?;
                let mut names: Vec<String> = statuses.iter().map(|row| row["name"].as_str().unwrap_or_default().to_lowercase()).collect();
                names.sort();
                names.dedup();
                // An update can move a context between pages, leaving another context unread.
                if names.len() != statuses.len() {
                    return fail("unavailable");
                }
                statuses.sort_by_key(|row| -row["at"].as_i64().unwrap_or(-1));
                rows.extend(statuses);
                Ok((rows, truncated || more))
            }
            _ => {
                let endpoint = format!("{root}/compare/{}...{head}", summary["baseSha"].as_str().unwrap_or_default());
                let response = self.api(&endpoint, &["--header", "Accept: application/vnd.github.diff"]).await?;
                let media = response.headers.get("content-type").map(|value| value.split(';').next().unwrap_or_default().trim().to_lowercase());
                if !media.is_some_and(|media| matches!(media.as_str(), "application/vnd.github.diff" | "application/vnd.github.v3.diff")) {
                    return fail("unavailable");
                }
                diff_rows(&response.body, summary)
            }
        }
    }
}

fn split_response(stdout: &str) -> (Option<u16>, HashMap<String, String>, &str) {
    let split = ["\r\n\r\n", "\n\n"].iter().find_map(|end| stdout.split_once(end));
    let Some((head, body)) = split.filter(|(head, _)| head.starts_with("HTTP/")) else {
        return (None, HashMap::new(), stdout);
    };
    let mut lines = head.lines();
    let status = lines.next().and_then(|line| line.split_whitespace().nth(1)?.parse().ok());
    let headers = lines.filter_map(|line| line.split_once(':')).map(|(key, value)| (key.trim().to_lowercase(), value.trim().to_owned()));
    (status, headers.collect(), body)
}

/// Whether a `Link` header names a next page. `None` without the header.
fn has_next(link: Option<&str>, page: usize) -> Result<Option<bool>> {
    let Some(link) = link else { return Ok(None) };
    let mut last = None;
    let mut next = false;
    for entry in link.split(',') {
        let (url, relation) = entry.trim().split_once(';').ok_or("unavailable")?;
        let url = url.trim().strip_prefix('<').and_then(|url| url.strip_suffix('>')).ok_or("unavailable")?;
        let relation = relation.trim().strip_prefix("rel=").ok_or("unavailable")?.trim_matches('"').to_lowercase();
        match relation.as_str() {
            "next" => next = true,
            "last" => last = Some(url),
            "first" | "prev" => {}
            _ => return fail("unavailable"),
        }
    }
    if let Some(url) = last.filter(|_| !next) {
        let query = url.split_once('?').map_or("", |(_, query)| query);
        let mut pages = query.split('&').filter_map(|pair| pair.strip_prefix("page="));
        if pages.next() != Some(&page.to_string()) || pages.next().is_some() {
            return fail("unavailable");
        }
    }
    Ok(Some(next))
}

fn json_of(text: &str) -> Result<Value> {
    serde_json::from_str(text).map_err(|_| "unsupported_content".into())
}

fn text(value: &Value) -> Result<&str> {
    value.as_str().filter(|text| !text.contains('\0')).ok_or_else(|| "unsupported_content".into())
}

fn count(value: &Value) -> Result<u64> {
    value.as_u64().ok_or_else(|| "unavailable".into())
}

fn timestamp(value: &Value) -> Result<i64> {
    parse_iso_ms(text(value)?).ok_or_else(|| "unavailable".into())
}

fn actor(value: &Value) -> Result<Value> {
    if value["login"].is_string() {
        Ok(json!({ "login": text(&value["login"])? }))
    } else {
        Ok(Value::Null)
    }
}

fn add_body(row: &mut Value, body: &Value) -> Result<()> {
    let body = if body.is_null() { "" } else { text(body)? };
    let mut end = body.len().min(BODY_BYTES);
    while !body.is_char_boundary(end) {
        end -= 1;
    }
    row["body"] = json!(body[..end]);
    row["bodyTruncated"] = json!(end < body.len());
    Ok(())
}

fn row_id(row: &Value, prefix: &str) -> String {
    let id = ["node_id", "id", "sha"].iter().map(|key| &row[*key]).find(|id| !id.is_null());
    match id {
        Some(Value::String(id)) => format!("{prefix}:{id}"),
        Some(Value::Number(id)) => format!("{prefix}:{id}"),
        // Timeline entries sometimes have no GitHub id, including commit references.
        _ => format!("{prefix}:{}", sha256_bytes_hex(row.to_string().as_bytes())),
    }
}

fn timeline_row(row: &Value) -> Result<Option<Value>> {
    let dates = [&row["created_at"], &row["author"]["date"], &row["commit"]["author"]["date"], &row["submitted_at"], &row["updated_at"]];
    let Some(at) = dates.into_iter().find(|date| !date.is_null()).and_then(|date| parse_iso_ms(date.as_str()?)) else {
        return Ok(None);
    };
    let by = if row["actor"].is_null() { &row["user"] } else { &row["actor"] };
    Ok(Some(json!({ "id": row_id(row, "event"), "event": text(&row["event"])?, "actor": actor(by)?, "at": at })))
}

fn comment(row: &Value, source: &str) -> Result<Option<Value>> {
    let review = source == "review";
    let mut comment = json!({
        "id": row_id(row, source),
        "source": source,
        "author": actor(&row["user"])?,
        "at": timestamp(&row["created_at"])?,
        "path": if review { json!(text(&row["path"])?) } else { Value::Null },
        "line": row["line"].as_u64().filter(|line| review && *line > 0),
    });
    add_body(&mut comment, &row["body"])?;
    Ok(Some(comment))
}

fn review(row: &Value) -> Result<Option<Value>> {
    // A review that its author has not sent yet has no time.
    if row["submitted_at"].is_null() {
        return Ok(None);
    }
    let mut review = json!({
        "id": row_id(row, "review"),
        "author": actor(&row["user"])?,
        "state": text(&row["state"])?,
        "at": timestamp(&row["submitted_at"])?,
    });
    add_body(&mut review, &row["body"])?;
    Ok(Some(review))
}

fn file(row: &Value) -> Result<Option<Value>> {
    let previous = &row["previous_filename"];
    Ok(Some(json!({
        "path": text(&row["filename"])?,
        "previousPath": if previous.is_string() { json!(text(previous)?) } else { Value::Null },
        "status": text(&row["status"])?,
        "additions": count(&row["additions"])?,
        "deletions": count(&row["deletions"])?,
    })))
}

fn status(row: &Value) -> Result<Option<Value>> {
    let at = if row["updated_at"].is_null() { &row["created_at"] } else { &row["updated_at"] };
    Ok(Some(json!({
        "id": row_id(row, "status"),
        "name": text(&row["context"])?,
        "status": text(&row["state"])?,
        "conclusion": text(&row["state"])?,
        "at": at.as_str().and_then(parse_iso_ms),
    })))
}

fn check_run(row: &Value, repo: &str, head: &str, detailed: bool) -> Result<Value> {
    let time = |key: &str| row[key].as_str().and_then(parse_iso_ms);
    let (start, completed) = (time("started_at"), time("completed_at"));
    let at = if row["completed_at"].is_null() { start } else { completed };
    let mut check = json!({
        "id": row_id(row, "run"),
        "name": text(&row["name"])?,
        "status": text(&row["status"])?,
        "conclusion": if row["conclusion"].is_null() { Value::Null } else { json!(text(&row["conclusion"])?) },
        "at": at,
    });
    if detailed && row["head_sha"] == head {
        let workflow = row["app"]["name"].as_str().filter(|name| !name.is_empty() && name.len() <= 256 && !name.contains('\0'));
        check["startedAt"] = json!(start.filter(|start| completed.map_or(at == Some(*start), |end| *start <= end)));
        check["completedAt"] = json!(completed);
        check["workflow"] = json!(workflow);
        check["url"] = json!(check_run_url(row, repo));
    }
    Ok(check)
}

fn check_run_url(row: &Value, repo: &str) -> Option<String> {
    let id = row["id"].as_u64().filter(|id| (1..=crate::identity_ext::MAX_SAFE_INTEGER).contains(id))?;
    let path: Vec<&str> = row["html_url"].as_str()?.strip_prefix("https://github.com/")?.split('/').collect();
    let (named, run) = match path[..] {
        [owner, name, "runs", run] => ([owner, name], run),
        [owner, name, "actions", "runs", workflow, "job", job] if is_number(workflow) => ([owner, name], job),
        _ => return None,
    };
    (named.join("/").eq_ignore_ascii_case(repo) && run == id.to_string()).then(|| format!("https://{GITHUB_HOST}/{repo}/runs/{id}"))
}

fn is_number(text: &str) -> bool {
    text.parse::<u64>().is_ok_and(|n| n <= crate::identity_ext::MAX_SAFE_INTEGER && n.to_string() == text && n > 0)
}

struct FilePatch<'a> {
    path: String,
    binary: bool,
    patch: &'a str,
    additions: u64,
    deletions: u64,
}

/// A path as Git writes it in a header, without `a/` or `b/`.
fn header_path(raw: &str, prefix: &str) -> Option<String> {
    let raw = raw.trim_end_matches('\t');
    let path = match raw.strip_prefix('"').and_then(|raw| raw.strip_suffix('"')) {
        None => raw.to_owned(),
        Some(quoted) => {
            let mut bytes = Vec::new();
            let mut rest = quoted.bytes().peekable();
            while let Some(byte) = rest.next() {
                if byte != b'\\' {
                    bytes.push(byte);
                    continue;
                }
                match rest.next()? {
                    b'n' => bytes.push(b'\n'),
                    b't' => bytes.push(b'\t'),
                    b'r' => bytes.push(b'\r'),
                    digit @ b'0'..=b'7' => {
                        let more = [rest.next()?, rest.next()?];
                        let value = [digit, more[0], more[1]].iter().try_fold(0u32, |sum, d| Some(sum * 8 + (*d as char).to_digit(8)?))?;
                        bytes.push(u8::try_from(value).ok()?);
                    }
                    other => bytes.push(other),
                }
            }
            String::from_utf8(bytes).ok()?
        }
    };
    path.strip_prefix(prefix).map(str::to_owned)
}

fn split_patch(patch: &str) -> Option<Vec<FilePatch<'_>>> {
    let mut files: Vec<FilePatch<'_>> = Vec::new();
    let mut starts = Vec::new();
    // Lines of the current hunk that are still to come, before and after the change.
    let (mut old, mut new) = (0u64, 0u64);
    let mut at = 0;
    for line in patch.split_inclusive('\n') {
        let start = at;
        at += line.len();
        let line = line.strip_suffix('\n')?;
        if old > 0 || new > 0 {
            let file = files.last_mut()?;
            match line.bytes().next() {
                Some(b'+') => (new, file.additions) = (new.checked_sub(1)?, file.additions + 1),
                Some(b'-') => (old, file.deletions) = (old.checked_sub(1)?, file.deletions + 1),
                Some(b' ') | None => (old, new) = (old.checked_sub(1)?, new.checked_sub(1)?),
                Some(b'\\') => {}
                _ => return None,
            }
            continue;
        }
        if let Some(names) = line.strip_prefix("diff --git ") {
            // Without a rename both names are the same.
            let path = header_path(names.split_at_checked(names.len() / 2)?.1.trim_start(), "b/").unwrap_or_default();
            files.push(FilePatch { path, binary: false, patch: "", additions: 0, deletions: 0 });
            starts.push(start);
            continue;
        }
        let file = files.last_mut()?;
        if let Some(range) = line.strip_prefix("@@ -") {
            let mut sizes = range.split(" @@").next()?.split(" +").map(|side| side.split_once(',').map_or(Some(1), |(_, n)| n.parse().ok()));
            (old, new) = (sizes.next()??, sizes.next()??);
        } else if line.starts_with("Binary files ") || line == "GIT binary patch" {
            file.binary = true;
        } else if let Some(path) = line.strip_prefix("rename to ").or_else(|| line.strip_prefix("copy to ")) {
            file.path = header_path(path, "")?;
        } else if let Some(path) = line.strip_prefix("--- ").and_then(|path| header_path(path, "a/")) {
            file.path = path;
        } else if let Some(path) = line.strip_prefix("+++ ").and_then(|path| header_path(path, "b/")) {
            file.path = path;
        }
    }
    if old > 0 || new > 0 {
        return None;
    }
    starts.push(patch.len());
    for (file, range) in files.iter_mut().zip(starts.windows(2)) {
        file.patch = &patch[range[0]..range[1]];
    }
    Some(files)
}

fn diff_rows(patch: &str, summary: &Value) -> Result<(Vec<Value>, bool)> {
    if patch.contains('\0') {
        return fail("unsupported_content");
    }
    let files = split_patch(patch).ok_or("unavailable")?;
    let sum = |of: fn(&FilePatch<'_>) -> u64| files.iter().map(of).sum::<u64>();
    // A diff that GitHub cut short must not pass as the whole one.
    if summary["changedFiles"] != files.len() || summary["additions"] != sum(|f| f.additions) || summary["deletions"] != sum(|f| f.deletions) {
        return fail("unavailable");
    }
    let mut rows = Vec::new();
    for file in files.iter().take(SECTION_ROWS) {
        if file.path.is_empty() {
            return fail("unsupported_content");
        }
        let large = file.patch.len() > PATCH_BYTES || json!(file.patch).to_string().len() > 90 * 1024;
        let state = if file.binary { "binary" } else if large { "too_large" } else { "complete" };
        rows.push(json!({ "path": file.path, "state": state, "patch": (state == "complete").then_some(file.patch) }));
    }
    Ok((rows, files.len() > SECTION_ROWS))
}

impl Previews {
    /// Answers `github.preview` and `github.previewPage` with the preview.
    pub(crate) async fn read(&self, client: &str, thread: &str, cwd: &Path, body: &Value) -> Result<Value> {
        let (target, expires_at, page) = parse(body).ok_or("invalid")?;
        if expires_at > now() + EXPIRY_LIMIT_MS {
            return fail("invalid");
        }
        let mut reader = Reader { previews: self, cwd, until: Instant::now() + REQUEST, expires_at, bytes: SECTION_BYTES };
        reader.check()?;
        let _active = {
            let mut active = self.active.lock().unwrap();
            if active.values().sum::<usize>() >= MAX_ACTIVE || active.get(client).is_some_and(|count| *count >= MAX_CLIENT_ACTIVE) {
                return fail("busy");
            }
            *active.entry(client.to_owned()).or_default() += 1;
            Active(self, client)
        };
        self.prune();
        let Target { kind, repo, number } = target;
        let key = json!([client, thread, cwd, kind, repo, number]).to_string();
        let entry = match &page {
            None => None,
            Some(page) => {
                let entry = self.snapshot(page.snapshot).filter(|entry| entry.key == key).ok_or("stale")?;
                // The cursor is checked before GitHub is asked.
                if let Some(cursor) = page.cursor {
                    let sections = entry.sections.lock().await;
                    page_start(sections.get(page.section), cursor, page.detailed_checks)?;
                }
                Some(entry)
            }
        };
        let credential = self.credential(&reader).await?;
        if entry.as_ref().is_some_and(|entry| entry.credential != credential) {
            return fail("stale");
        }
        let read = async {
            let summary = reader.summary(&target).await?;
            match (&page, &entry) {
                (Some(page), Some(entry)) => {
                    same_revision(entry, &summary, page.section)?;
                    self.page(&mut reader, &target, entry, page).await
                }
                _ => Ok(json!({
                    "kind": kind, "repo": repo, "number": number,
                    "snapshot": b64u(&random_bytes::<16>()), "fetchedAt": now(), "summary": summary,
                })),
            }
        };
        let preview = match read.await {
            Err(failure) => {
                if matches!(failure.code, "github_no_access" | "not_found" | "gh_not_logged_in") {
                    self.snapshots.lock().unwrap().retain(|snapshot| snapshot.key != key);
                }
                return Err(failure);
            }
            Ok(preview) => preview,
        };
        if self.credential(&reader).await? != credential {
            return fail("stale");
        }
        if preview.to_string().len() > PREVIEW_BYTES {
            return fail("too_large");
        }
        if entry.is_none() {
            self.keep(key, credential, &preview);
        }
        Ok(preview)
    }

    /// A change of account ends what the last one could see.
    async fn credential(&self, reader: &Reader<'_>) -> Result<String> {
        let credential = reader.credential().await;
        let mut snapshots = self.snapshots.lock().unwrap();
        match &credential {
            Ok(credential) => snapshots.retain(|snapshot| snapshot.credential == *credential),
            Err(failure) if failure.code == "gh_not_logged_in" => snapshots.clear(),
            Err(_) => {}
        }
        credential
    }

    fn snapshot(&self, id: &str) -> Option<Arc<Snapshot>> {
        self.snapshots.lock().unwrap().iter().find(|snapshot| snapshot.id == id).cloned()
    }

    fn keep(&self, key: String, credential: String, preview: &Value) {
        let mut snapshots = self.snapshots.lock().unwrap();
        // The one before may still be on the screen.
        let older = snapshots.iter().filter(|snapshot| snapshot.key == key).count().saturating_sub(1);
        let mut dropped = 0;
        snapshots.retain(|snapshot| {
            let drop = snapshot.key == key && dropped < older;
            dropped += usize::from(drop);
            !drop
        });
        snapshots.push(Arc::new(Snapshot {
            id: preview["snapshot"].as_str().unwrap_or_default().to_owned(),
            key,
            credential,
            overview: preview.clone(),
            expires_at: now() + SNAPSHOT_AGE_MS,
            bytes: AtomicUsize::new(preview.to_string().len()),
            sections: Default::default(),
        }));
    }

    fn prune(&self) {
        let now = now();
        let mut snapshots = self.snapshots.lock().unwrap();
        snapshots.retain(|snapshot| snapshot.expires_at > now);
        while snapshots.iter().map(|snapshot| snapshot.bytes.load(Ordering::Relaxed)).sum::<usize>() > CACHE_BYTES {
            snapshots.remove(0);
        }
    }

    async fn page(&self, reader: &mut Reader<'_>, target: &Target<'_>, entry: &Snapshot, page: &Page<'_>) -> Result<Value> {
        let mut sections = entry.sections.lock().await;
        if !sections.contains_key(page.section) {
            if page.cursor.is_some() {
                return fail("stale");
            }
            let fetched_at = now();
            let (rows, truncated) = reader.section(target, page.section, &entry.overview["summary"], page.detailed_checks).await?;
            if matches!(page.section, "files" | "diff") {
                same_revision(entry, &reader.summary(target).await?, page.section)?;
            }
            let bytes = json!(rows).to_string().len();
            if bytes > SECTION_BYTES {
                return fail("too_large");
            }
            entry.bytes.fetch_add(bytes, Ordering::Relaxed);
            let section = Section { rows, truncated, fetched_at, detailed_checks: page.detailed_checks, starts: Vec::new() };
            sections.insert(page.section.to_owned(), section);
        }
        let section = sections.get_mut(page.section).ok_or("stale")?;
        let start = match page.cursor {
            Some(cursor) => page_start(Some(section), cursor, page.detailed_checks)?,
            None if section.detailed_checks != page.detailed_checks => return fail("stale"),
            None => 0,
        };
        let mut end = (start + PAGE_ROWS).min(section.rows.len());
        loop {
            let more = end < section.rows.len();
            let mut preview: Map<String, Value> = entry.overview.as_object().cloned().unwrap_or_default();
            preview.remove("summary");
            preview.extend([
                ("fetchedAt".to_owned(), json!(section.fetched_at)),
                ("section".to_owned(), json!(page.section)),
                ("cursor".to_owned(), json!(page.cursor)),
                ("next".to_owned(), json!(more.then(|| format!("r{end}")))),
                ("truncated".to_owned(), json!(!more && section.truncated)),
                ("items".to_owned(), json!(section.rows[start..end])),
            ]);
            let preview = Value::Object(preview);
            if preview.to_string().len() <= PREVIEW_BYTES {
                if more && !section.starts.contains(&end) {
                    section.starts.push(end);
                }
                return Ok(preview);
            }
            if end - start <= 1 {
                return fail("too_large");
            }
            end -= 1;
        }
    }
}

fn page_start(section: Option<&Section>, cursor: &str, detailed_checks: bool) -> Result<usize> {
    let start = cursor.strip_prefix('r').and_then(|start| start.parse().ok());
    let known = section.filter(|section| section.detailed_checks == detailed_checks).and_then(|section| {
        section.starts.iter().copied().find(|known| Some(*known) == start)
    });
    known.ok_or_else(|| "stale".into())
}

fn same_revision(entry: &Snapshot, current: &Value, section: &str) -> Result<()> {
    let shown = &entry.overview["summary"];
    let changed = |key: &str| shown[key] != current[key];
    let code = matches!(section, "files" | "diff");
    if (code && changed("baseSha")) || ((code || section == "checks") && changed("headSha")) {
        return fail("stale");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requests_are_checked() {
        let page = |section: &str| json!({ "op": "github.previewPage", "kind": "issue", "repo": "acme/app", "number": 7,
            "snapshot": "abc", "section": section, "cursor": null, "expiresAt": 1 });
        assert!(parse(&page("comments")).is_some());
        assert!(parse(&page("checks")).is_none());
        let mut pr = page("files");
        pr["kind"] = json!("pr");
        assert!(parse(&pr).is_some());
        pr["checkRowVersion"] = json!(2);
        assert!(parse(&pr).is_none());
        pr["section"] = json!("checks");
        assert!(parse(&pr).unwrap().2.unwrap().detailed_checks);
    }

    #[test]
    fn a_link_header_tells_whether_there_is_more() {
        let url = "https://api.github.com/repositories/1/x?per_page=25&page";
        assert_eq!(has_next(None, 1), Ok(None));
        assert_eq!(has_next(Some(&format!("<{url}=2>; rel=\"next\", <{url}=4>; rel=\"last\"")), 1), Ok(Some(true)));
        assert_eq!(has_next(Some(&format!("<{url}=1>; rel=\"prev\", <{url}=2>; rel=\"last\"")), 2), Ok(Some(false)));
        // Says that there are more pages, but not which one is next.
        assert!(has_next(Some(&format!("<{url}=4>; rel=\"last\"")), 2).is_err());
        assert!(has_next(Some("garbage"), 1).is_err());
    }

    #[test]
    fn only_links_to_the_check_itself_are_shown() {
        let head = "b".repeat(40);
        let mut run = json!({
            "id": 1123, "node_id": "CR_1", "name": "macOS build", "status": "completed", "conclusion": "success", "head_sha": head,
            "started_at": "2026-11-27T00:00:00Z", "completed_at": "2026-11-27T00:01:20Z", "app": { "name": "GitHub Actions" },
            "html_url": "https://github.com/Fixture/Repo/actions/runs/810/job/1123",
        });
        let shown = |run: &Value| check_run(run, "fixture/repo", &head, true).unwrap();
        let check = shown(&run);
        assert_eq!(check["url"], "https://github.com/fixture/repo/runs/1123");
        assert_eq!((&check["workflow"], &check["id"]), (&json!("GitHub Actions"), &json!("run:CR_1")));
        assert!(check["completedAt"].as_i64().unwrap() - check["startedAt"].as_i64().unwrap() == 80_000);
        assert!(check_run(&run, "fixture/repo", &head, false).unwrap().get("url").is_none());
        for url in [
            "https://example.invalid/fixture/repo/runs/1123",
            "https://github.com/fixture/other/runs/1123",
            "https://github.com/fixture/repo/runs/1123?attempt=2",
            "https://github.com:443/fixture/repo/runs/1123",
            "https://github.com/fixture/repo/actions/runs/012/job/1123",
            "https://github.com/fixture/repo/runs/1123\n",
            "https://github.com/fixture/repo/actions/runs/1123/job/810",
        ] {
            run["html_url"] = json!(url);
            assert_eq!(shown(&run)["url"], Value::Null, "{url}");
        }
        (run["started_at"], run["completed_at"]) = (run["completed_at"].clone(), run["started_at"].clone());
        assert_eq!(shown(&run)["startedAt"], Value::Null);
        run["head_sha"] = json!("a".repeat(40));
        assert!(shown(&run).get("url").is_none());
    }

    #[test]
    fn a_diff_is_split_by_file_and_must_be_whole() {
        let patch = "diff --git a/a.txt b/a.txt\nindex 1..2 100644\n--- a/a.txt\n+++ b/a.txt\n@@ -1,2 +1,2 @@\n same\n--- old\n+++ new\n\
                     diff --git a/x y b/x y\nnew file mode 100644\nindex 0..1\nBinary files /dev/null and b/x y differ\n\
                     diff --git a/old b/new\nsimilarity index 100%\nrename from old\nrename to new\n\
                     diff --git \"a/\\303\\244\" \"b/\\303\\244\"\ndeleted file mode 100644\n--- \"a/\\303\\244\"\n+++ /dev/null\n@@ -1 +0,0 @@\n-gone\n";
        let summary = json!({ "changedFiles": 4, "additions": 1, "deletions": 2 });
        let (rows, truncated) = diff_rows(patch, &summary).unwrap();
        let shown: Vec<_> = rows.iter().map(|row| (row["path"].as_str().unwrap(), row["state"].as_str().unwrap())).collect();
        assert_eq!(shown, [("a.txt", "complete"), ("x y", "binary"), ("new", "complete"), ("ä", "complete")]);
        assert!(!truncated && rows[0]["patch"].as_str().unwrap().ends_with("+++ new\n") && rows[1]["patch"].is_null());
        assert_eq!(diff_rows(patch, &json!({ "changedFiles": 4, "additions": 9, "deletions": 2 })), fail("unavailable"));
        assert_eq!(diff_rows(&patch[..patch.len() - 6], &summary), fail("unavailable"));
    }

    #[tokio::test]
    async fn pages_keep_every_row() {
        let previews = Previews::default();
        let overview = json!({ "kind": "pr", "repo": "acme/app", "number": 7, "snapshot": "abc", "fetchedAt": 1, "summary": {} });
        previews.keep("key".into(), "token".into(), &overview);
        let entry = previews.snapshot("abc").unwrap();
        let rows: Vec<Value> = (0..40).map(|n| json!({ "id": n, "body": "x".repeat(8 * 1024) })).collect();
        let section = Section { rows, truncated: true, fetched_at: 2, detailed_checks: false, starts: Vec::new() };
        entry.sections.lock().await.insert("comments".into(), section);
        let target = Target { kind: "pr", repo: "acme/app", number: 7 };
        let mut reader = Reader { previews: &previews, cwd: Path::new("/"), until: Instant::now(), expires_at: 0, bytes: 0 };
        let (mut cursor, mut seen) = (None::<String>, Vec::new());
        loop {
            let page = Page { snapshot: "abc", section: "comments", cursor: cursor.as_deref(), detailed_checks: false };
            let shown = previews.page(&mut reader, &target, &entry, &page).await.unwrap();
            assert!(shown.to_string().len() <= PREVIEW_BYTES);
            seen.extend(shown["items"].as_array().unwrap().iter().map(|row| row["id"].as_u64().unwrap()));
            assert_eq!(shown["truncated"], shown["next"].is_null());
            match shown["next"].as_str() {
                Some(next) => cursor = Some(next.to_owned()),
                None => break,
            }
        }
        assert_eq!(seen, (0..40).collect::<Vec<_>>());
        let page = Page { snapshot: "abc", section: "comments", cursor: Some("r3"), detailed_checks: false };
        assert_eq!(previews.page(&mut reader, &target, &entry, &page).await, fail("stale"));
    }
}
