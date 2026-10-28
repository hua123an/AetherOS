//! Cross-platform local IPC transport for the daemon protocol.

use std::io;
use std::path::Path;
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};

#[cfg(windows)]
use tokio::net::windows::named_pipe::{
    ClientOptions, NamedPipeClient, NamedPipeServer, ServerOptions,
};
#[cfg(unix)]
use tokio::net::UnixStream;

#[cfg(unix)]
use std::os::unix::fs::{FileTypeExt, MetadataExt, PermissionsExt};

pub enum LocalStream {
    #[cfg(unix)]
    Unix(UnixStream),
    #[cfg(windows)]
    Client(NamedPipeClient),
    #[cfg(windows)]
    Server(NamedPipeServer),
}
pub type LocalReadHalf = tokio::io::ReadHalf<LocalStream>;
pub type LocalWriteHalf = tokio::io::WriteHalf<LocalStream>;

pub struct LocalListener {
    #[cfg(unix)]
    inner: tokio::net::UnixListener,
    #[cfg(windows)]
    name: String,
    #[cfg(windows)]
    first: Option<NamedPipeServer>,
}

/// Return the platform's default per-state endpoint.
pub fn default_endpoint(state_dir: &Path) -> io::Result<String> {
    #[cfg(unix)]
    {
        Ok(state_dir.join("openpi.sock").to_string_lossy().into_owned())
    }
    #[cfg(windows)]
    {
        Ok(format!(
            r"\\.\pipe\openpi-{}-{:016x}",
            user_sid()?,
            stable_hash(&state_dir.to_string_lossy())
        ))
    }
}

/// Validate and normalize an endpoint supplied by a caller.
pub fn endpoint_for_path(input: &str) -> io::Result<String> {
    #[cfg(unix)]
    {
        Ok(input.to_owned())
    }
    #[cfg(windows)]
    {
        if input.starts_with(r"\\") && !input.starts_with(r"\\.\pipe\") {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "remote named pipes are not permitted",
            ));
        }
        Ok(pipe_name(input))
    }
}

impl LocalStream {
    pub async fn connect(path: impl AsRef<str>) -> io::Result<Self> {
        let endpoint = endpoint_for_path(path.as_ref())?;
        #[cfg(unix)]
        {
            let stream = UnixStream::connect(&endpoint).await?;
            verify_peer(&stream)?;
            Ok(Self::Unix(stream))
        }
        #[cfg(windows)]
        {
            let client = ClientOptions::new().open(&endpoint)?;
            if let Err(e) = verify_pipe_server(&client) {
                drop(client);
                return Err(e);
            }
            Ok(Self::Client(client))
        }
    }
    pub fn into_split(self) -> (LocalReadHalf, LocalWriteHalf) {
        tokio::io::split(self)
    }
}

impl LocalListener {
    pub fn bind(path: impl AsRef<Path>) -> io::Result<Self> {
        #[cfg(unix)]
        {
            let p = path.as_ref();
            if let Some(parent) = p.parent().filter(|parent| !parent.as_os_str().is_empty()) {
                std::fs::create_dir_all(parent)?;
            }
            prepare_socket_path(p)?;
            let inner = tokio::net::UnixListener::bind(p)?;
            // Do not change a caller-owned parent directory or process-wide umask.
            // No connection is served before chmod; accept also checks the peer UID.
            std::fs::set_permissions(p, std::fs::Permissions::from_mode(0o600))?;
            Ok(Self { inner })
        }
        #[cfg(windows)]
        {
            let name = endpoint_for_path(&path.as_ref().to_string_lossy())?;
            let first = create_pipe(&name, true)?;
            Ok(Self {
                name,
                first: Some(first),
            })
        }
    }
    pub async fn accept(&mut self) -> io::Result<(LocalStream, ())> {
        #[cfg(unix)]
        {
            let (stream, _) = self.inner.accept().await?;
            verify_peer(&stream)?;
            Ok((LocalStream::Unix(stream), ()))
        }
        #[cfg(windows)]
        {
            // Borrow until connect succeeds. Cancellation therefore leaves the instance available.
            let first = self
                .first
                .as_ref()
                .ok_or_else(|| io::Error::new(io::ErrorKind::BrokenPipe, "listener closed"))?;
            first.connect().await?;
            // Build the next instance before taking the connected one. If this
            // fails, retry retains an owned instance instead of panicking.
            let next = create_pipe(&self.name, false)?;
            let server = self
                .first
                .replace(next)
                .ok_or_else(|| io::Error::new(io::ErrorKind::BrokenPipe, "listener closed"))?;
            Ok((LocalStream::Server(server), ()))
        }
    }
}

#[cfg(unix)]
fn prepare_socket_path(p: &Path) -> io::Result<()> {
    match std::fs::symlink_metadata(p) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e),
        Ok(m) if m.file_type().is_symlink() || !m.file_type().is_socket() => Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            "endpoint is not a socket",
        )),
        Ok(m) => {
            if m.uid() != unsafe { libc::geteuid() } {
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "socket owned by another user",
                ));
            }
            // A full backlog or permission error does NOT prove staleness.
            // A nonblocking probe avoids hanging the daemon's startup thread.
            let probe = socket2::Socket::new(socket2::Domain::UNIX, socket2::Type::STREAM, None)?;
            probe.set_nonblocking(true)?;
            match probe.connect(&socket2::SockAddr::unix(p)?) {
                Ok(()) => Err(io::Error::new(
                    io::ErrorKind::AddrInUse,
                    "endpoint is active",
                )),
                Err(e) if e.kind() == io::ErrorKind::ConnectionRefused => {
                    let current = std::fs::symlink_metadata(p)?;
                    if !current.file_type().is_socket()
                        || current.uid() != m.uid()
                        || current.ino() != m.ino()
                        || current.dev() != m.dev()
                    {
                        return Err(io::Error::new(
                            io::ErrorKind::AlreadyExists,
                            "endpoint changed during stale check",
                        ));
                    }
                    std::fs::remove_file(p)
                }
                Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
                Err(e) => Err(e),
            }
        }
    }
}
#[cfg(unix)]
fn verify_peer(stream: &UnixStream) -> io::Result<()> {
    // Tokio uses SO_PEERCRED on Linux and getpeereid on macOS/BSD.
    match stream.peer_cred() {
        Ok(cred) => {
            if cred.uid() != unsafe { libc::geteuid() } {
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "peer is another user",
                ));
            }
            Ok(())
        }
        // On macOS/BSD, getpeereid() returns ENOTCONN if the client already
        // disconnected or shut down its write end before accept() / verify_peer() ran
        // (e.g. fire-and-forget CLI commands like scripts/install-daemon.sh shutdown).
        // The Unix socket permissions (0600) already guarantee only the same user could connect.
        Err(e) if e.kind() == io::ErrorKind::NotConnected => Ok(()),
        Err(e) => Err(e),
    }
}

#[cfg(windows)]
fn stable_hash(s: &str) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    s.hash(&mut h);
    h.finish()
}
#[cfg(windows)]
pub fn pipe_name(input: &str) -> String {
    if input.starts_with(r"\\.\pipe\") {
        input.to_owned()
    } else {
        format!(r"\\.\pipe\openpi-{:016x}", stable_hash(input))
    }
}

#[cfg(windows)]
fn create_pipe(name: &str, first: bool) -> io::Result<NamedPipeServer> {
    let sid = user_sid()?;
    let sddl = format!("D:P(A;;GA;;;{})", sid);
    let mut wide: Vec<u16> = sddl.encode_utf16().chain(std::iter::once(0)).collect();
    let mut sd: *mut std::ffi::c_void = std::ptr::null_mut();
    let ok = unsafe {
        windows_sys::Win32::Security::Authorization::ConvertStringSecurityDescriptorToSecurityDescriptorW(wide.as_mut_ptr(), 1, &mut sd, std::ptr::null_mut())
    };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    let mut attributes = windows_sys::Win32::Security::SECURITY_ATTRIBUTES {
        nLength: std::mem::size_of::<windows_sys::Win32::Security::SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: sd,
        bInheritHandle: 0,
    };
    // Tokio expects SECURITY_ATTRIBUTES*, NOT SECURITY_DESCRIPTOR*. The latter
    // compiles as a void pointer but makes native CreateNamedPipeW fail.
    let result = unsafe {
        ServerOptions::new()
            .first_pipe_instance(first)
            .reject_remote_clients(true)
            .create_with_security_attributes_raw(
                name,
                (&mut attributes as *mut windows_sys::Win32::Security::SECURITY_ATTRIBUTES).cast(),
            )
    };
    unsafe {
        windows_sys::Win32::Foundation::LocalFree(sd);
    }
    result
}

#[cfg(windows)]
fn token_sid(token: *mut std::ffi::c_void) -> io::Result<Vec<u8>> {
    use windows_sys::Win32::Security::{GetLengthSid, GetTokenInformation, TokenUser, TOKEN_USER};
    let mut n = 0u32;
    unsafe {
        GetTokenInformation(token, TokenUser, std::ptr::null_mut(), 0, &mut n);
    }
    // TOKEN_USER contains a pointer; the backing buffer must be aligned.
    let mut b = vec![0usize; (n as usize).div_ceil(std::mem::size_of::<usize>())];
    if unsafe { GetTokenInformation(token, TokenUser, b.as_mut_ptr().cast(), n, &mut n) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let tu = unsafe { &*(b.as_ptr() as *const TOKEN_USER) };
    let len = unsafe { GetLengthSid(tu.User.Sid) } as usize;
    if len == 0 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid user SID",
        ));
    }
    Ok(unsafe { std::slice::from_raw_parts(tu.User.Sid.cast::<u8>(), len).to_vec() })
}

#[cfg(windows)]
fn user_sid() -> io::Result<String> {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::Security::TOKEN_QUERY;
    use windows_sys::Win32::System::Threading::GetCurrentProcess;
    use windows_sys::Win32::System::Threading::OpenProcessToken;
    let mut tok: *mut std::ffi::c_void = std::ptr::null_mut();
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut tok) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let sid = token_sid(tok);
    unsafe {
        CloseHandle(tok);
    }
    let sid = sid?;
    let mut text: *mut u16 = std::ptr::null_mut();
    if unsafe {
        windows_sys::Win32::Security::Authorization::ConvertSidToStringSidW(
            sid.as_ptr().cast_mut().cast::<std::ffi::c_void>(),
            &mut text,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    let mut n = 0usize;
    unsafe {
        while *text.add(n) != 0 {
            n += 1;
        }
    }
    let out = String::from_utf16_lossy(unsafe { std::slice::from_raw_parts(text, n) });
    unsafe {
        windows_sys::Win32::Foundation::LocalFree(text.cast());
    }
    Ok(out)
}

#[cfg(windows)]
fn verify_pipe_server(client: &NamedPipeClient) -> io::Result<()> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::Security::TOKEN_QUERY;
    use windows_sys::Win32::System::Pipes::GetNamedPipeServerProcessId;
    use windows_sys::Win32::System::Threading::OpenProcessToken;
    use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
    let mut pid = 0u32;
    if unsafe { GetNamedPipeServerProcessId(client.as_raw_handle() as _, &mut pid) } == 0
        || pid == 0
    {
        return Err(io::Error::last_os_error());
    }
    let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if process.is_null() {
        return Err(io::Error::last_os_error());
    }
    let mut server_tok: *mut std::ffi::c_void = std::ptr::null_mut();
    let ok = unsafe { OpenProcessToken(process, TOKEN_QUERY, &mut server_tok) };
    let result = if ok == 0 {
        Err(io::Error::last_os_error())
    } else {
        let server = token_sid(server_tok);
        unsafe {
            CloseHandle(server_tok);
        }
        let mut current_tok: *mut std::ffi::c_void = std::ptr::null_mut();
        let current = if unsafe {
            OpenProcessToken(
                windows_sys::Win32::System::Threading::GetCurrentProcess(),
                TOKEN_QUERY,
                &mut current_tok,
            )
        } == 0
        {
            Err(io::Error::last_os_error())
        } else {
            let x = token_sid(current_tok);
            unsafe {
                CloseHandle(current_tok);
            }
            x
        };
        match (server, current) {
            (Ok(a), Ok(b)) if a == b => Ok(()),
            _ => Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "pipe server belongs to another user",
            )),
        }
    };
    unsafe {
        CloseHandle(process);
    }
    result
}

impl AsyncRead for LocalStream {
    fn poll_read(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        b: &mut ReadBuf<'_>,
    ) -> std::task::Poll<io::Result<()>> {
        match self.as_mut().get_mut() {
            #[cfg(unix)]
            Self::Unix(s) => std::pin::Pin::new(s).poll_read(cx, b),
            #[cfg(windows)]
            Self::Client(s) => std::pin::Pin::new(s).poll_read(cx, b),
            #[cfg(windows)]
            Self::Server(s) => std::pin::Pin::new(s).poll_read(cx, b),
        }
    }
}
impl AsyncWrite for LocalStream {
    fn poll_write(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        b: &[u8],
    ) -> std::task::Poll<io::Result<usize>> {
        match self.as_mut().get_mut() {
            #[cfg(unix)]
            Self::Unix(s) => std::pin::Pin::new(s).poll_write(cx, b),
            #[cfg(windows)]
            Self::Client(s) => std::pin::Pin::new(s).poll_write(cx, b),
            #[cfg(windows)]
            Self::Server(s) => std::pin::Pin::new(s).poll_write(cx, b),
        }
    }
    fn poll_flush(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<io::Result<()>> {
        match self.as_mut().get_mut() {
            #[cfg(unix)]
            Self::Unix(s) => std::pin::Pin::new(s).poll_flush(cx),
            #[cfg(windows)]
            Self::Client(s) => std::pin::Pin::new(s).poll_flush(cx),
            #[cfg(windows)]
            Self::Server(s) => std::pin::Pin::new(s).poll_flush(cx),
        }
    }
    fn poll_shutdown(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<io::Result<()>> {
        match self.as_mut().get_mut() {
            #[cfg(unix)]
            Self::Unix(s) => std::pin::Pin::new(s).poll_shutdown(cx),
            #[cfg(windows)]
            Self::Client(s) => std::pin::Pin::new(s).poll_shutdown(cx),
            #[cfg(windows)]
            Self::Server(s) => std::pin::Pin::new(s).poll_shutdown(cx),
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    #[cfg(unix)]
    #[tokio::test]
    async fn local_round_trip() {
        let p = std::env::temp_dir().join(format!("openpi-transport-{}.sock", std::process::id()));
        let _ = std::fs::remove_file(&p);
        let mut l = LocalListener::bind(&p).unwrap();
        assert_eq!(
            std::fs::metadata(&p).unwrap().permissions().mode() & 0o777,
            0o600
        );
        let c = LocalStream::connect(p.to_str().unwrap()).await.unwrap();
        let (_, mut w) = c.into_split();
        let (s, _) = l.accept().await.unwrap();
        let (mut r, _) = s.into_split();
        tokio::io::AsyncWriteExt::write_all(&mut w, b"ok")
            .await
            .unwrap();
        let mut b = [0; 2];
        tokio::io::AsyncReadExt::read_exact(&mut r, &mut b)
            .await
            .unwrap();
        assert_eq!(&b, b"ok");
        let _ = std::fs::remove_file(p);
    }
}
