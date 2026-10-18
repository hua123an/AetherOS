use openpi_transport::{LocalListener, LocalStream};

#[cfg(unix)]
use std::io;

#[cfg(unix)]
mod unix {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use std::path::{Path, PathBuf};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    fn path(tag: &str) -> PathBuf {
        std::env::temp_dir().join(format!("opi-sec-{}-{}", std::process::id(), tag))
    }

    fn remove(path: &Path) {
        let _ = std::fs::remove_file(path);
        let _ = std::fs::remove_dir_all(path);
    }

    #[tokio::test]
    async fn stale_socket_is_replaced_and_socket_is0600() {
        let p = path("stale.sock");
        remove(&p);
        let first = LocalListener::bind(&p).unwrap();
        drop(first);
        assert!(p.exists());

        let listener = LocalListener::bind(&p).expect("stale socket should be replaceable");
        let mode = std::fs::metadata(&p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        drop(listener);
        remove(&p);
    }

    #[tokio::test]
    async fn active_socket_refuses_second_bind() {
        let p = path("active.sock");
        remove(&p);
        let listener = LocalListener::bind(&p).unwrap();
        let err = match LocalListener::bind(&p) {
            Ok(_) => panic!("active socket must not be replaced"),
            Err(err) => err,
        };
        assert!(matches!(
            err.kind(),
            io::ErrorKind::AddrInUse | io::ErrorKind::AlreadyExists
        ));
        drop(listener);
        remove(&p);
    }

    #[tokio::test]
    async fn ordinary_file_and_symlink_are_rejected_without_modification() {
        let file = path("ordinary");
        let target = path("symlink-target");
        let link = path("symlink");
        remove(&file);
        remove(&target);
        remove(&link);
        std::fs::write(&file, b"do not replace").unwrap();
        let before = std::fs::read(&file).unwrap();
        assert!(LocalListener::bind(&file).is_err());
        assert_eq!(std::fs::read(&file).unwrap(), before);

        std::fs::write(&target, b"symlink target stays").unwrap();
        std::os::unix::fs::symlink(&target, &link).unwrap();
        assert!(LocalListener::bind(&link).is_err());
        assert_eq!(std::fs::read(&target).unwrap(), b"symlink target stays");
        assert!(std::fs::symlink_metadata(&link)
            .unwrap()
            .file_type()
            .is_symlink());
        remove(&file);
        remove(&target);
        remove(&link);
    }

    #[tokio::test]
    async fn bind_does_not_change_existing_parent_permissions() {
        let parent = path("parent");
        let socket = parent.join("ipc.sock");
        remove(&parent);
        std::fs::create_dir(&parent).unwrap();
        std::fs::set_permissions(&parent, std::fs::Permissions::from_mode(0o755)).unwrap();
        let before = std::fs::metadata(&parent).unwrap().permissions().mode() & 0o777;
        let listener = LocalListener::bind(&socket).unwrap();
        let after = std::fs::metadata(&parent).unwrap().permissions().mode() & 0o777;
        assert_eq!(before, 0o755);
        assert_eq!(after, before);
        drop(listener);
        remove(&parent);
    }

    #[tokio::test]
    async fn same_uid_roundtrip_works_after_split() {
        let p = path("roundtrip.sock");
        remove(&p);
        let mut listener = LocalListener::bind(&p).unwrap();
        let client = LocalStream::connect(p.to_str().unwrap()).await.unwrap();
        let (mut cr, mut cw) = client.into_split();
        let (server, _) = listener.accept().await.unwrap();
        let (mut sr, mut sw) = server.into_split();
        cw.write_all(b"ping").await.unwrap();
        let mut request = [0u8; 4];
        sr.read_exact(&mut request).await.unwrap();
        assert_eq!(&request, b"ping");
        sw.write_all(b"pong").await.unwrap();
        let mut response = [0u8; 4];
        cr.read_exact(&mut response).await.unwrap();
        assert_eq!(&response, b"pong");
        drop(listener);
        remove(&p);
    }

    #[test]
    fn socket_owned_by_different_uid_is_rejected_when_root_is_available() {
        if unsafe { libc::geteuid() } != 0 {
            eprintln!("skipping different-uid socket test: root privileges unavailable");
            return;
        }
        let p = path("other-owner.sock");
        remove(&p);
        let raw = std::os::unix::net::UnixListener::bind(&p).unwrap();
        drop(raw);
        let cpath = std::ffi::CString::new(p.as_os_str().as_encoded_bytes()).unwrap();
        let rc = unsafe { libc::chown(cpath.as_ptr(), 65_534, 65_534) };
        assert_eq!(rc, 0, "chown failed: {}", io::Error::last_os_error());
        let err = match LocalListener::bind(&p) {
            Ok(_) => panic!("socket owned by another uid must be rejected"),
            Err(err) => err,
        };
        assert_eq!(err.kind(), io::ErrorKind::PermissionDenied);
        assert!(p.exists());
        remove(&p);
    }
}

#[cfg(windows)]
mod windows {
    use super::*;
    use openpi_transport::{default_endpoint, endpoint_for_path};
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    fn state(name: &str) -> std::path::PathBuf {
        std::env::temp_dir().join(format!("opi-sec-{}-{}", std::process::id(), name))
    }

    async fn exchange(listener: &mut LocalListener, endpoint: &str, n: u8) {
        let client = LocalStream::connect(endpoint).await.unwrap();
        let (mut cr, mut cw) = client.into_split();
        let (server, _) = listener.accept().await.unwrap();
        let (mut sr, mut sw) = server.into_split();
        cw.write_all(&[n]).await.unwrap();
        let mut got = [0u8; 1];
        sr.read_exact(&mut got).await.unwrap();
        assert_eq!(got, [n]);
        sw.write_all(&[n.wrapping_add(1)]).await.unwrap();
        cr.read_exact(&mut got).await.unwrap();
        assert_eq!(got, [n.wrapping_add(1)]);
    }

    #[tokio::test]
    async fn named_pipe_roundtrip_second_bind_and_repeated_accepts() {
        let endpoint = default_endpoint(&state("main")).unwrap();
        let mut listener = LocalListener::bind(Path::new(&endpoint)).unwrap();
        assert!(LocalListener::bind(Path::new(&endpoint)).is_err());
        exchange(&mut listener, &endpoint, 1).await;
        exchange(&mut listener, &endpoint, 2).await;
        exchange(&mut listener, &endpoint, 3).await;
    }

    #[tokio::test]
    async fn cancelled_accept_keeps_listener_usable() {
        let endpoint = default_endpoint(&state("cancel")).unwrap();
        let mut listener = LocalListener::bind(Path::new(&endpoint)).unwrap();
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(30), listener.accept())
                .await
                .is_err()
        );
        exchange(&mut listener, &endpoint, 9).await;
    }

    #[tokio::test]
    async fn anonymous_token_cannot_open_pipe() {
        use windows_sys::Win32::Foundation::{
            CloseHandle, GENERIC_READ, GENERIC_WRITE, INVALID_HANDLE_VALUE,
        };
        use windows_sys::Win32::Security::{ImpersonateAnonymousToken, RevertToSelf};
        use windows_sys::Win32::Storage::FileSystem::{
            CreateFileW, FILE_ATTRIBUTE_NORMAL, OPEN_EXISTING,
        };
        use windows_sys::Win32::System::Threading::GetCurrentThread;

        let endpoint = default_endpoint(&state("anonymous")).unwrap();
        let _listener = LocalListener::bind(Path::new(&endpoint)).unwrap();
        let wide: Vec<u16> = OsStr::new(&endpoint)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let impersonated = unsafe { ImpersonateAnonymousToken(GetCurrentThread()) } != 0;
        if !impersonated {
            eprintln!("skipping anonymous named-pipe test: anonymous impersonation unavailable");
            return;
        }
        let handle = unsafe {
            CreateFileW(
                wide.as_ptr(),
                GENERIC_READ | GENERIC_WRITE,
                0,
                std::ptr::null(),
                OPEN_EXISTING,
                FILE_ATTRIBUTE_NORMAL,
                std::ptr::null_mut(),
            )
        };
        let last_error = if handle == INVALID_HANDLE_VALUE {
            std::io::Error::last_os_error()
        } else {
            unsafe { CloseHandle(handle) };
            std::io::Error::from_raw_os_error(0)
        };
        assert_ne!(
            unsafe { RevertToSelf() },
            0,
            "failed to restore thread identity"
        );
        assert!(
            handle == INVALID_HANDLE_VALUE,
            "anonymous token unexpectedly opened the pipe: {last_error}"
        );
        assert_eq!(
            last_error.kind(),
            std::io::ErrorKind::PermissionDenied,
            "only access-denied proves the ACL rejected anonymous access"
        );
    }

    #[test]
    fn endpoint_validation_and_state_isolation() {
        assert!(endpoint_for_path(r"\\server\share\pipe").is_err());
        let a = default_endpoint(&state("a")).unwrap();
        let b = default_endpoint(&state("b")).unwrap();
        assert!(a.starts_with(r"\\.\pipe\"));
        assert!(
            a.contains("-S-"),
            "default endpoint must include the current user SID: {a}"
        );
        assert_ne!(
            a, b,
            "different state directories must not share an endpoint"
        );
    }
}
