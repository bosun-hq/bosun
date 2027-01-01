//! `bosund join` and `bosund login`: adding this machine to an account from a terminal.
//! Counterpart of `apps/bosund/src/{join,join-invite,login}.ts`.

use std::fs::File;
use std::io::{self, BufRead, BufReader, IsTerminal, Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::PathBuf;
use std::time::Duration;
use tokio::sync::mpsc;

use crate::config::{BosunConfig, BosunPaths, load_or_create_config, load_or_create_identity, save_config};
use crate::crypto::{random_bytes, DeviceIdentity};
use crate::identity_ext::join_request;
use crate::local_pairing::commit_join;
use crate::local_relay::{LocalRelayBroker, LocalRelayOptions};
use crate::machine_sign_in::{in_browser, redeem_ticket, start_email, verify_email, SignedIn};
use crate::pairing::{parse_locator, parse_relay, JoinPrompts, Joined, Joiner, PairCode, PairError, PairMode, Room};
use crate::relay::{send_local_ipc, LocalIpcRequest};
use crate::service::{try_private_file_lock, DEFAULT_STAGING_RELAY_URL};
use crate::sign_out::lock_operator;
use crate::upgrade::{paired_account, ParsedRelayUrl, UpgradeContext};

type Result<T> = std::result::Result<T, PairError>;

pub enum Invitation {
    /// Show a QR code and a short code, and wait for a device to use one of them.
    Codes,
    Words,
    SignIn,
    Locator(String),
    Stdin,
    File(PathBuf),
}

pub struct LoginOptions {
    pub headless: bool,
    pub code_from_stdin: bool,
    /// Sign in with a one-time ticket from standard input, without a question.
    pub ticket: bool,
    pub name: Option<String>,
}

fn out(text: &str) {
    print!("{text}");
    let _ = io::stdout().flush();
}

fn failed(err: impl std::fmt::Display) -> PairError {
    PairError::new("failed", err.to_string())
}

fn env_text(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|text| !text.is_empty())
}

struct Enrollment {
    paths: BosunPaths,
    config: BosunConfig,
    device: DeviceIdentity,
    relay: ParsedRelayUrl,
}

impl Enrollment {
    /// `None` when the machine has an account and `if_needed` accepts that.
    fn start(paths: BosunPaths, relay: Option<String>, if_needed: bool) -> Result<Option<Self>> {
        paths.ensure_dirs().map_err(failed)?;
        let staging = cfg!(target_os = "linux") && env_text("BOSUN_STAGING_LOCAL").as_deref() == Some("1");
        let staging = staging.then(|| parse_relay(DEFAULT_STAGING_RELAY_URL)).transpose()?;
        let requested = relay.map(|relay| parse_relay(&relay)).transpose()?;
        if staging.is_some() && requested.is_some() && staging != requested {
            return Err(PairError::invalid("Linux staging requires the staging account endpoint"));
        }
        if let Some((_, paired)) = paired_account(&paths.home)? {
            if staging.is_some_and(|staging| staging.endpoint() != paired) {
                return Err(PairError::invalid("Linux staging requires a staging pairing"));
            }
            return if if_needed { Ok(None) } else { Err(PairError::new("already_paired", "this machine still has an account; run `bosun sign-out` first, then pair it again")) };
        }
        let device = load_or_create_identity(&paths).map_err(failed)?;
        let config = load_or_create_config(&paths, &device).map_err(failed)?;
        let relay = match staging.or(requested) {
            Some(relay) => relay,
            None => {
                let configured = env_text("BOSUN_ACCOUNT_URL").or_else(|| env_text("BOSUN_RELAY_URL")).or_else(|| config.relay.clone());
                let missing = "pass --relay, or set BOSUN_ACCOUNT_URL or config.json relay before pairing";
                parse_relay(&configured.ok_or_else(|| PairError::new("missing_relay", missing))?)?
            }
        };
        Ok(Some(Self { paths, config, device, relay }))
    }

    async fn pair(&self, name: &str, room: Room, mode: PairMode, prompts: Prompts<'_>) -> Result<String> {
        let mut joiner = Joiner { relay: &self.relay, device: &self.device, name, prompts };
        let joined = joiner.run(room, &mode, &self.paths.home, |account| join_request(&self.device, account)).await?;
        let account = joined.account.clone();
        self.save(joined).await?;
        Ok(account)
    }

    /// A running daemon stores the account itself, so it connects at once.
    async fn save(&self, joined: Joined) -> Result<()> {
        let relay = self.relay.endpoint();
        let request = LocalIpcRequest::JoinCommit {
            account: joined.account.clone(),
            relay: relay.clone(),
            checkpoint: joined.checkpoint.clone(),
        };
        for _ in 0..100 {
            if let Ok(reply) = send_local_ipc(&self.paths.local_socket, &request).await {
                return if reply.ok { Ok(()) } else { Err(failed(reply.error.unwrap_or_default())) };
            }
            // Without a daemon this command holds the daemon's place. Otherwise one is starting or stopping.
            let lock = self.paths.home.join(".daemon.lock");
            if let Some(_daemon) = try_private_file_lock(&lock).map_err(failed)? {
                let broker = LocalRelayBroker::new(LocalRelayOptions::new(&self.paths.home, self.device.clone())).map_err(failed)?;
                let mut upgrade = UpgradeContext::new(self.paths.clone(), self.device.clone());
                upgrade.live_relay = self.config.live_relay.clone();
                upgrade.migrate_local_store = false;
                return Ok(commit_join(&broker, &upgrade, &joined.account, &relay, joined.checkpoint).await?);
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        Err(PairError::new("busy", "the daemon did not answer, run this command again"))
    }

    fn daemon_hint(&self) {
        if !self.paths.local_socket.exists() {
            let command = std::env::args().next().unwrap_or_else(|| "bosun".into());
            out(&format!("Start the daemon with `{command} service install`, or `{command} daemon` in this terminal.\n"));
        }
    }
}

/// Runs `work` until it ends or the person presses Ctrl-C, so the terminal and the room are left clean.
async fn interruptible<T>(work: impl std::future::Future<Output = Result<T>>) -> Result<T> {
    tokio::select! {
        result = work => result,
        _ = tokio::signal::ctrl_c() => Err(PairError::new("cancelled", "pairing cancelled")),
    }
}

pub async fn join(paths: BosunPaths, invitation: Invitation, relay: Option<String>, if_needed: bool) -> Result<()> {
    paths.ensure_dirs().map_err(failed)?;
    let _operator = lock_operator(&paths).map_err(failed)?;
    let Some(machine) = Enrollment::start(paths, relay, if_needed)? else {
        out("Bosun is already paired. Kept the existing pairing.\n");
        return Ok(());
    };
    interruptible(join_with(&machine, invitation)).await
}

async fn join_with(machine: &Enrollment, invitation: Invitation) -> Result<()> {
    let mut terminal = Terminal::default();
    let locator = match invitation {
        Invitation::Locator(ref locator) => Some(locator.clone()),
        Invitation::Stdin => Some(terminal.read_secret("Invitation locator: ").await?),
        Invitation::File(ref path) => Some(read_invite_file(path)?),
        _ => None,
    };
    let relay = &machine.relay;
    out(&format!("Pairing relay: {}\nMachine fingerprint: {}\n", relay.origin(), machine.device.device));
    let (room, mode) = match (&invitation, locator) {
        (_, Some(locator)) => {
            let rv = parse_locator(&locator).ok_or_else(|| PairError::invalid("Invalid invitation locator"))?;
            (Room::join(relay, &rv, 0).await?, PairMode::Invite { rv })
        }
        (Invitation::SignIn, _) => {
            let signed_in = in_browser(relay, &machine.device.device, out).await?;
            open_announced(machine, signed_in, 0).await?
        }
        (Invitation::Words, _) => {
            let (room, (words, code)) = open_code(relay, PairCode::words).await?;
            out(&format!("Pairing words: {words}\nWaiting for sponsor approval (up to 5 minutes)…\n"));
            (room, PairMode::Code(code))
        }
        _ => {
            let (mut by_qr, ((), qr)) = open_code(relay, || ((), PairCode::qr())).await?;
            let (mut by_text, (text, short)) = open_code(relay, PairCode::short).await?;
            out(&format!("{}\n", terminal_qr(&qr.join_uri(relay, by_qr.expires_at))?));
            out(&format!("Pairing code: {text}\nWaiting for sponsor approval (up to 5 minutes)…\n"));
            let (room, unused, code) = tokio::select! {
                peer = by_qr.wait_for_peer() => { peer?; (by_qr, by_text, qr) }
                peer = by_text.wait_for_peer() => { peer?; (by_text, by_qr, short) }
            };
            unused.close().await;
            (room, PairMode::Code(code))
        }
    };
    let prompts = Prompts { terminal: &mut terminal, login: None, agreed: false };
    let account = machine.pair(&machine.config.machine_name, room, mode, prompts).await?;
    out(&format!("Paired with {account}\n"));
    machine.daemon_hint();
    Ok(())
}

pub async fn login(paths: BosunPaths, options: LoginOptions, relay: Option<String>, if_needed: bool) -> Result<()> {
    paths.ensure_dirs().map_err(failed)?;
    let _operator = lock_operator(&paths).map_err(failed)?;
    let Some(machine) = Enrollment::start(paths, relay, if_needed)? else {
        out("Bosun 已连接，保留现有配对。\n");
        return Ok(());
    };
    interruptible(login_with(&machine, options)).await
}

async fn login_with(machine: &Enrollment, options: LoginOptions) -> Result<()> {
    let relay = &machine.relay;
    let name = options.name.as_deref().map(str::trim).filter(|name| !name.is_empty()).unwrap_or(&machine.config.machine_name);
    let mut terminal = Terminal::default();
    let (room, mode) = if options.ticket {
        let ticket = terminal.read_secret("Ticket: ").await?;
        // The host name of such a machine means nothing to the person, so the daemon keeps this one.
        let config = BosunConfig { machine_name: name.to_owned(), ..machine.config.clone() };
        save_config(&machine.paths, &config).map_err(failed)?;
        let signed_in = redeem_ticket(relay, &machine.device.device, &ticket).await?;
        open_announced(machine, signed_in, 1).await?
    } else if options.code_from_stdin {
        let entered = join_entered(relay, &terminal.read_secret("Pairing code or invitation: ").await?).await?;
        out("已连接配对房间，请在客户端确认添加这台机器…\n");
        entered
    } else {
        let narrow = terminal.columns().is_some_and(|columns| columns < 60);
        if narrow && !options.headless {
            out("当前终端宽度较窄，自动切换为账号邮箱登录模式…\n");
        }
        match if options.headless || narrow { None } else { wait_for_scan(relay, name, &mut terminal).await? } {
            Some(scanned) => scanned,
            None => {
                let signed_in = sign_in(machine, &mut terminal).await?;
                let announced = open_announced(machine, signed_in, 1).await?;
                out("已向你的其他设备发送确认推送，请在手机或电脑上点选校验码…\n");
                announced
            }
        }
    };
    let prompts = Prompts { terminal: &mut terminal, login: Some(name), agreed: options.ticket };
    let account = machine.pair(name, room, mode, prompts).await?;
    out(&format!("已连接到账号 {account}。\n"));
    machine.daemon_hint();
    Ok(())
}

/// A code from the app: an invitation, a short code or the link of a QR code.
async fn join_entered(relay: &ParsedRelayUrl, text: &str) -> Result<(Room, PairMode)> {
    if let Some(rv) = parse_locator(text) {
        return Ok((Room::join(relay, &rv, 1).await?, PairMode::Invite { rv }));
    }
    let code = if text.starts_with("http://") || text.starts_with("https://") {
        let (link_relay, code) = PairCode::parse_machine_url(text)?;
        if link_relay != *relay {
            return Err(PairError::new("relay_mismatch", "配对链接指向的服务器与当前配置的服务器不一致。"));
        }
        code
    } else {
        PairCode::parse_short(text)?
    };
    Ok((Room::join(relay, &code.rv, 0).await?, PairMode::Code(code)))
}

/// `None` when the person pressed Enter to sign in by email instead.
async fn wait_for_scan(relay: &ParsedRelayUrl, name: &str, terminal: &mut Terminal) -> Result<Option<(Room, PairMode)>> {
    let (mut room, ((), code)) = open_code(relay, || ((), PairCode::qr())).await?;
    out(&format!("{}\n用手机 Bosun 扫上方二维码添加这台机器（{name}）。\n", terminal_qr(&code.machine_url(relay, room.expires_at))?));
    out(if terminal.is_open() {
        "手机不在身边？按回车改用账号邮箱登录（或运行 bosun login --headless）…\n"
    } else {
        "等待手机扫码确认（5 分钟内有效）…\n"
    });
    let scanned = tokio::select! {
        peer = room.wait_for_peer() => { peer?; true }
        _ = terminal.pressed_enter() => false,
    };
    if scanned {
        return Ok(Some((room, PairMode::Code(code))));
    }
    room.close().await;
    Ok(None)
}

async fn sign_in(machine: &Enrollment, terminal: &mut Terminal) -> Result<SignedIn> {
    let (relay, device) = (&machine.relay, &machine.device.device);
    let email = terminal.ask("请输入账号邮箱（输入 b 改用浏览器登录）: ").await.unwrap_or_default().trim().to_lowercase();
    if email.is_empty() || email == "b" {
        return in_browser(relay, device, out).await;
    }
    start_email(relay, device, &email).await?;
    out(&format!("已发送 6 位验证码至 {email}\n"));
    let otp = terminal.ask("请输入 6 位验证码: ").await.unwrap_or_default();
    verify_email(relay, device, &email, otp.trim()).await
}

async fn open_announced(machine: &Enrollment, signed_in: SignedIn, proto: u8) -> Result<(Room, PairMode)> {
    let rv = random_bytes::<16>().to_vec();
    let room = Room::open(&machine.relay, &rv, proto).await?;
    signed_in.announce(&machine.relay, &machine.device.device, &rv, room.expires_at).await?;
    Ok((room, PairMode::SignIn { rv, account: signed_in.account }))
}

/// Opens a room for a new code. Another machine can already use the room of a short code.
async fn open_code<T>(relay: &ParsedRelayUrl, generate: impl Fn() -> (T, PairCode)) -> Result<(Room, (T, PairCode))> {
    loop {
        let (text, code) = generate();
        match Room::open(relay, &code.rv, 0).await {
            Err(err) if err.code == "rv_busy" => {}
            opened => return Ok((opened?, (text, code))),
        }
    }
}

fn terminal_qr(text: &str) -> Result<String> {
    let qr = qrcodegen::QrCode::encode_text(text, qrcodegen::QrCodeEcc::Medium).map_err(failed)?;
    let size = qr.size();
    let mut rows = Vec::new();
    for y in (-4..size + 4).step_by(2) {
        let row: String = (-4..size + 4)
            .map(|x| match (qr.get_module(x, y), qr.get_module(x, y + 1)) {
                (false, false) => ' ',
                (true, false) => '▀',
                (false, true) => '▄',
                (true, true) => '█',
            })
            .collect();
        rows.push(format!("\x1b[30;107m{row}\x1b[0m"));
    }
    Ok(rows.join("\n"))
}

/// The file must belong to this user alone, because the locator lets anyone take the invitation.
fn read_invite_file(path: &std::path::Path) -> Result<String> {
    let refused = || PairError::invalid("Invitation file must be a readable regular file owned by you with mode 0600");
    let file = File::options().read(true).custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK).open(path).map_err(|_| refused())?;
    let meta = file.metadata().map_err(|_| refused())?;
    if !meta.is_file() || meta.uid() != crate::service::current_uid() || meta.mode() & 0o7777 != 0o600 {
        return Err(refused());
    }
    let mut text = String::new();
    file.take(64).read_to_string(&mut text).map_err(|_| refused())?;
    Ok(text.trim_end().to_owned())
}

// ---- terminal ----

/// The person's terminal, also when standard input is something else, as in `curl … | sh`.
#[derive(Default)]
struct Terminal {
    lines: Option<Option<mpsc::UnboundedReceiver<String>>>,
}

impl Terminal {
    fn lines(&mut self) -> Option<&mut mpsc::UnboundedReceiver<String>> {
        self.lines
            .get_or_insert_with(|| {
                let input: Box<dyn Read + Send> = if io::stdin().is_terminal() {
                    Box::new(io::stdin())
                } else {
                    Box::new(File::open("/dev/tty").ok()?)
                };
                let (tx, rx) = mpsc::unbounded_channel();
                // A blocked read cannot be cancelled, so it must not hold up the end of the command.
                std::thread::spawn(move || {
                    for line in BufReader::new(input).lines() {
                        if !line.is_ok_and(|line| tx.send(line).is_ok()) {
                            break;
                        }
                    }
                });
                Some(rx)
            })
            .as_mut()
    }

    fn is_open(&mut self) -> bool {
        self.lines().is_some()
    }

    async fn ask(&mut self, prompt: &str) -> Option<String> {
        let lines = self.lines()?;
        // A line typed before the question is not an answer to it.
        while lines.try_recv().is_ok() {}
        out(prompt);
        lines.recv().await
    }

    async fn pressed_enter(&mut self) {
        let pressed = match self.lines() {
            Some(lines) => lines.recv().await,
            None => None,
        };
        if pressed.is_none() {
            std::future::pending::<()>().await;
        }
    }

    fn columns(&self) -> Option<u16> {
        // SAFETY: `size` is a valid winsize for the kernel to fill in.
        unsafe {
            let mut size: libc::winsize = std::mem::zeroed();
            (libc::ioctl(libc::STDOUT_FILENO, libc::TIOCGWINSZ, &mut size) == 0 && size.ws_col > 0).then_some(size.ws_col)
        }
    }

    /// Reads one line without showing it, or all of a redirected standard input.
    async fn read_secret(&mut self, prompt: &str) -> Result<String> {
        const MAX: u64 = 512;
        let text = if io::stdin().is_terminal() {
            let _hidden = HiddenInput::start();
            eprint!("{prompt}");
            let line = match self.lines() {
                Some(lines) => lines.recv().await,
                None => None,
            };
            eprintln!();
            line.unwrap_or_default()
        } else {
            let mut text = String::new();
            io::stdin().take(MAX + 1).read_to_string(&mut text).map_err(failed)?;
            text
        };
        let text = text.trim();
        if text.is_empty() || text.len() as u64 > MAX {
            return Err(PairError::invalid("Invalid pairing code or invitation"));
        }
        Ok(text.to_owned())
    }
}

struct HiddenInput(Option<libc::termios>);

impl HiddenInput {
    fn start() -> Self {
        let fd = io::stdin().as_raw_fd();
        // SAFETY: `state` is a valid termios for the kernel to fill in, and is used only if it did.
        unsafe {
            let mut state: libc::termios = std::mem::zeroed();
            if libc::tcgetattr(fd, &mut state) != 0 {
                return Self(None);
            }
            let mut hidden = state;
            hidden.c_lflag &= !libc::ECHO;
            libc::tcsetattr(fd, libc::TCSANOW, &hidden);
            Self(Some(state))
        }
    }
}

impl Drop for HiddenInput {
    fn drop(&mut self) {
        if let Some(ref state) = self.0 {
            // SAFETY: `state` came from `tcgetattr` on the same terminal.
            unsafe { libc::tcsetattr(io::stdin().as_raw_fd(), libc::TCSANOW, state) };
        }
    }
}

struct Prompts<'a> {
    terminal: &'a mut Terminal,
    /// The machine's name when `bosund login` asks.
    login: Option<&'a str>,
    /// Whoever passed the ticket has chosen the account already.
    agreed: bool,
}

impl Prompts<'_> {
    async fn agree(&mut self, prompt: &str, default: bool) -> bool {
        match self.terminal.ask(prompt).await {
            Some(answer) => matches!(answer.trim().to_lowercase().as_str(), "y" | "yes") || (default && answer.trim().is_empty()),
            None => false,
        }
    }
}

fn spaced(digits: &str) -> String {
    format!("{} {}", &digits[..3], &digits[3..])
}

impl JoinPrompts for Prompts<'_> {
    async fn compare(&mut self, digits: &str) -> bool {
        let prompt = match self.login {
            Some(_) => format!("校验码 {} 与批准设备一致吗？[y/N] ", spaced(digits)),
            None => format!("Does {digits} match the approving device? [y/N] "),
        };
        self.agree(&prompt, false).await
    }

    fn show(&mut self, digits: &str) {
        if self.agreed {
            return;
        }
        out(&format!("\n校验码：{}\n请在已登录的 Bosun 中选择这组数字…\n", spaced(digits)));
    }

    async fn confirm_account(&mut self, account: &str, relay: &str, hint: Option<&str>) -> bool {
        if self.agreed {
            return true;
        }
        match self.login {
            Some(name) => self.agree(&format!("确认将 {name} 接入账号 {}？[Y/n] ", hint.unwrap_or(account)), true).await,
            None => self.agree(&format!("Join account {account} through {relay}? [y/N] "), false).await,
        }
    }
}
