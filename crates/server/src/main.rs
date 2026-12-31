use anyhow::{ensure, Context};
use piik_core::{
    host::{TransitMode, TransitPolicy},
    wire::{HostingMode, RoomCreationPolicy},
};
use piik_native::peer::server_udp::ServerUdp;
use piik_server::{domain::Domain, listener_client_address, serve_server, web};
use serde::de::{value::StrDeserializer, DeserializeOwned};
use std::{
    net::{IpAddr, SocketAddr},
    path::PathBuf,
};

mod owner_link;
mod release;

fn setting(key: &str) -> anyhow::Result<Option<String>> {
    match std::env::var(key) {
        Ok(value) => Ok(Some(value)),
        Err(std::env::VarError::NotPresent) => Ok(None),
        Err(std::env::VarError::NotUnicode(_)) => anyhow::bail!("{key} must be valid Unicode"),
    }
}

fn enum_setting<T: DeserializeOwned>(key: &str) -> anyhow::Result<Option<T>> {
    setting(key)?.map(|value| {
        T::deserialize(StrDeserializer::<serde::de::value::Error>::new(&value))
            .with_context(|| format!("Invalid {key}"))
    }).transpose()
}

fn warn_ignored_seed<T: serde::Serialize + Eq>(key: &str, requested: Option<T>, saved: T) {
    if let Some(value) = requested.filter(|value| *value != saved) {
        log::warn!(
            "Ignoring {key}={} for this existing channel. Using the saved value {}. Remove {key} from the startup configuration.",
            serde_json::json!(value), serde_json::json!(saved),
        );
    }
}

const LEGACY_SERVER_SETTINGS: &[&str] = &[
    "PIIK_ENV",
    "SFU_ONLY",
    "SITE_ACCESS_PASSWORD",
    "ROOM_DATABASE_PATH",
    "PUBLIC_BASE_URL",
    "TLS_SELF_SIGNED",
    "TLS_CERT_FILE",
    "TLS_KEY_FILE",
    "SFU_UDP_PORT",
    "SFU_LISTEN_HOST",
    "SFU_PUBLIC_IP",
    "STUN_URLS",
    "STUN_LISTEN_HOST",
    "NAT_PREDICTION_ENABLED",
    "LISTEN_HOST",
    "ALLOWED_ORIGINS",
    "MAX_VIEWERS_PER_ROOM",
    "ROOM_EMPTY_TIMEOUT_SECONDS",
    "ENDPOINT_MEDIA_COPY_CAPACITY",
];

const SERVER_USAGE: &str = "\
Usage:
  piik-server
  piik-server owner-link
  piik-server tunnel [--trusted-proxies <ip[,ip...]>] [--web-dir <dir>] [--tunnel-url <[title=|404=]url-or-file>...]
  piik-server tunnel revoke <channel-id-or-origin>
  piik-server --check-release [--api-url <endpoint>]
  piik-server --version | -V
  piik-server --help | -h

Environment variables:
  PIIK_PORT                    TCP port (default: 8787)
  PIIK_BIND_ADDRESS            TCP bind IP (default: 127.0.0.1)
  PIIK_DATA_DIR                Persistent data directory (default: <exe-dir>/data)
  PIIK_WEB_DIR                 Static Web directory (default: <exe-dir>/web)
  PIIK_ASSET_BASE              Optional external static asset mirror (self | piik | https://...)
  PIIK_WEB_ORIGIN              Public Web origin (e.g. https://share.example.com)
  PIIK_INVITATION_ORIGIN       Optional separate public invitation origin
  PIIK_OWNER_KEY               Bootstrap owner key for a new channel
  PIIK_HOSTING_MODE            New channel hosting mode: lightweight | hosted
  PIIK_ROOM_CREATION_POLICY    New channel policy: ordinary | invite_only | owner_only
  PIIK_STANDBY_SCOPE           Peer preconnection: channel (default) | room | activity
  PIIK_ROOM_SCOPED_PRESENCE    Limit member visibility in lightweight invite-only channels (default: false)
  PIIK_SERVICE_TRANSIT         Server forwarding: off (default) | auto | required
  PIIK_SERVICE_TRANSIT_SCREEN  Screen, window and camera shares
  PIIK_SERVICE_TRANSIT_VOICE   Room voice
  PIIK_SERVICE_TRANSIT_FILES   Attachments and forwarded video bytes
                               Each override defaults to PIIK_SERVICE_TRANSIT.
  PIIK_UDP_PORT                Direct media UDP port (default: TCP port)
  PIIK_UDP_BIND_ADDRESS        Direct media UDP bind IP or hostname
  PIIK_UDP_PUBLIC_ADDRESS      Advertised media UDP IP:port
  PIIK_ICE_SERVERS             WebRTC ICE servers JSON array
  PIIK_TUNNEL_DOMAIN           Channel base domain for `piik-server tunnel` (e.g. example.com)
  PIIK_TUNNEL_CONTROL_HOST     Optional separate tunnel control host (default: PIIK_TUNNEL_DOMAIN)
  PIIK_TUNNEL_PUBLIC_SCHEME    Public tunnel URL scheme (default: https; http allowed only on localhost)
  PIIK_TUNNEL_PUBLIC_PORT      Optional non-default public tunnel TCP port
  PIIK_TUNNEL_JOIN_KEY         Optional admission key for new tunnel registrations
  PIIK_TUNNEL_TRUSTED_PROXIES  Optional comma-separated reverse-proxy IPs trusted for X-Forwarded-For
  PIIK_TUNNEL_MAX_TUNNELS      Optional max concurrent active tunnels (default: unlimited)
  PIIK_TUNNEL_REGISTER_RATE    Attempts/min per IPv4 address or IPv6 /64 (default: 10, 4x per IPv6 /48)
  PIIK_TUNNEL_WEB_DIR          Optional static Web directory served directly by `piik-server tunnel`
  PIIK_TUNNEL_URLS             Optional JSON array of operator pages [{\"title\":\"...\",\"url\":\"...\"},{\"kind\":\"404\",\"url\":\"...\"}]";

#[derive(Debug, PartialEq, Eq)]
enum ServerCommand {
    Serve,
    OwnerLink,
    Tunnel {
        trusted_proxies: Option<String>,
        web_dir: Option<PathBuf>,
        urls: Vec<String>,
    },
    TunnelRevoke(String),
    CheckRelease(String),
    Version,
    Help,
}

fn parse_server_args(
    arguments: impl IntoIterator<Item = std::ffi::OsString>,
) -> Result<ServerCommand, String> {
    let mut arguments = arguments.into_iter().map(|arg| {
        arg.into_string()
            .map_err(|_| "Arguments must be valid Unicode".to_owned())
    });
    let Some(first) = arguments.next().transpose()? else {
        return Ok(ServerCommand::Serve);
    };
    match first.as_str() {
        "tunnel" => {
            let mut trusted_proxies: Option<String> = None;
            let mut web_dir: Option<PathBuf> = None;
            let mut urls: Vec<String> = Vec::new();
            if let Some(argument) = arguments.next().transpose()? {
                if argument == "revoke" {
                    let target = arguments.next().transpose()?.ok_or_else(|| {
                        "tunnel revoke requires a channel label or origin".to_owned()
                    })?;
                    if target.trim().is_empty() {
                        return Err("tunnel revoke requires a channel label or origin".to_owned());
                    }
                    if let Some(extra) = arguments.next().transpose()? {
                        return Err(format!("Unexpected argument after tunnel revoke: {extra}"));
                    }
                    return Ok(ServerCommand::TunnelRevoke(target));
                }
                let mut pending = Some(argument);
                while let Some(argument) = match pending.take() {
                    Some(arg) => Some(arg),
                    None => arguments.next().transpose()?,
                } {
                    if let Some(value) = argument.strip_prefix("--trusted-proxies=") {
                        if trusted_proxies.is_some() {
                            return Err(format!("Duplicate argument after tunnel: {argument}"));
                        }
                        if value.trim().is_empty() {
                            return Err(
                                "--trusted-proxies requires a comma-separated IP list".to_owned(),
                            );
                        }
                        trusted_proxies = Some(value.to_owned());
                    } else if argument == "--trusted-proxies" && trusted_proxies.is_none() {
                        let value = arguments
                            .next()
                            .transpose()?
                            .filter(|v| !v.starts_with("--"))
                            .ok_or_else(|| {
                                "--trusted-proxies requires a comma-separated IP list".to_owned()
                            })?;
                        if value.trim().is_empty() {
                            return Err(
                                "--trusted-proxies requires a comma-separated IP list".to_owned(),
                            );
                        }
                        trusted_proxies = Some(value);
                    } else if let Some(value) = argument.strip_prefix("--web-dir=") {
                        if web_dir.is_some() {
                            return Err(format!("Duplicate argument after tunnel: {argument}"));
                        }
                        if value.trim().is_empty() {
                            return Err("--web-dir requires a directory path".to_owned());
                        }
                        web_dir = Some(PathBuf::from(value));
                    } else if argument == "--web-dir" && web_dir.is_none() {
                        let value = arguments
                            .next()
                            .transpose()?
                            .filter(|v| !v.starts_with("--"))
                            .ok_or_else(|| "--web-dir requires a directory path".to_owned())?;
                        if value.trim().is_empty() {
                            return Err("--web-dir requires a directory path".to_owned());
                        }
                        web_dir = Some(PathBuf::from(value));
                    } else if let Some(value) = argument.strip_prefix("--tunnel-url=") {
                        if value.trim().is_empty() {
                            return Err(
                                "--tunnel-url requires a [title=|404=]URL-or-file value".to_owned(),
                            );
                        }
                        urls.push(value.to_owned());
                    } else if argument == "--tunnel-url" {
                        let value = arguments
                            .next()
                            .transpose()?
                            .filter(|v| !v.starts_with("--"))
                            .ok_or_else(|| {
                                "--tunnel-url requires a [title=|404=]URL-or-file value".to_owned()
                            })?;
                        if value.trim().is_empty() {
                            return Err(
                                "--tunnel-url requires a [title=|404=]URL-or-file value".to_owned(),
                            );
                        }
                        urls.push(value);
                    } else {
                        return Err(format!(
                            "Unexpected or duplicate argument after tunnel: {argument}"
                        ));
                    }
                }
            }
            Ok(ServerCommand::Tunnel {
                trusted_proxies,
                web_dir,
                urls,
            })
        }
        "owner-link" => match arguments.next().transpose()? {
            None => Ok(ServerCommand::OwnerLink),
            Some(extra) => Err(format!("Unexpected argument after owner-link: {extra}")),
        },
        "--version" | "-V" => match arguments.next().transpose()? {
            None => Ok(ServerCommand::Version),
            Some(extra) => Err(format!("Unexpected argument after {first}: {extra}")),
        },
        "--help" | "-h" => match arguments.next().transpose()? {
            None => Ok(ServerCommand::Help),
            Some(extra) => Err(format!("Unexpected argument after {first}: {extra}")),
        },
        "--check-release" | "--api-url" => {
            let mut check = first == "--check-release";
            let mut endpoint = if first == "--api-url" {
                Some(
                    arguments
                        .next()
                        .transpose()?
                        .ok_or_else(|| "--api-url requires an endpoint".to_owned())?,
                )
            } else {
                None
            };
            while let Some(argument) = arguments.next().transpose()? {
                match argument.as_str() {
                    "--check-release" if !check => check = true,
                    "--api-url" if endpoint.is_none() => {
                        endpoint = Some(
                            arguments
                                .next()
                                .transpose()?
                                .ok_or_else(|| "--api-url requires an endpoint".to_owned())?,
                        );
                    }
                    other => return Err(format!("Unknown or duplicate argument: {other}")),
                }
            }
            if !check {
                return Err("--api-url requires --check-release".to_owned());
            }
            Ok(ServerCommand::CheckRelease(
                endpoint.unwrap_or_else(|| release::GITHUB_API.to_owned()),
            ))
        }
        other => Err(format!("Unknown argument: {other}")),
    }
}

fn validate_server_startup(directory: &std::path::Path) -> anyhow::Result<()> {
    let legacy: Vec<_> = LEGACY_SERVER_SETTINGS
        .iter()
        .copied()
        .filter(|name| std::env::var_os(name).is_some())
        .collect();
    ensure!(
        legacy.is_empty(),
        "Detected Piik 2.x configuration ({}). Use the matching 2.x binary or image, or start 3.0 with its own configuration and data directory.",
        legacy.join(", ")
    );
    match std::fs::symlink_metadata(directory.join("rooms.sqlite")) {
        Ok(_) => anyhow::bail!(
            "Detected a Piik 2.x data marker (rooms.sqlite). Start 3.0 with a separate data directory and keep the 2.x data intact."
        ),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error).context("Check the Server data directory for a Piik 2.x data marker"),
    }
    Ok(())
}

fn main() -> anyhow::Result<std::process::ExitCode> {
    piik_native::diagnostics::install_console()?;
    #[cfg(all(feature = "capture", target_os = "windows"))]
    if piik_native::capture::worker_entry()? {
        return Ok(std::process::ExitCode::SUCCESS);
    }
    let command = match parse_server_args(std::env::args_os().skip(1)) {
        Ok(command) => command,
        Err(message) => {
            eprintln!("{message}\n\n{SERVER_USAGE}");
            return Ok(std::process::ExitCode::from(2));
        }
    };
    match command {
        ServerCommand::Version => {
            let (version, revision) = release::build_identity();
            println!("piik-server {version} ({revision})");
            return Ok(std::process::ExitCode::SUCCESS);
        }
        ServerCommand::Help => {
            println!("{SERVER_USAGE}");
            return Ok(std::process::ExitCode::SUCCESS);
        }
        command => {
            #[cfg(all(feature = "capture", target_os = "windows"))]
            let _capture_runtime = piik_native::capture::Runtime::new()?;
            run_server(command)
        }
    }
}

fn listen(address: SocketAddr) -> anyhow::Result<tokio::net::TcpListener> {
    let socket = match address {
        SocketAddr::V4(_) => tokio::net::TcpSocket::new_v4()?,
        SocketAddr::V6(_) => tokio::net::TcpSocket::new_v6()?,
    };
    // Preserve Mio's bind semantics, especially exclusive use on Windows.
    #[cfg(not(windows))]
    socket.set_reuseaddr(true)?;
    // Let the OS size the accept queue for simultaneous reconnects after a restart.
    socket.bind(address)
        .and_then(|()| socket.listen(i32::MAX as u32))
        .with_context(|| format!("Bind Server TCP {address}"))
}

fn listen_address() -> anyhow::Result<SocketAddr> {
    let port = setting("PIIK_PORT")?
        .as_deref()
        .unwrap_or("8787")
        .parse::<u16>()
        .context("PIIK_PORT must be a port")?;
    let address = setting("PIIK_BIND_ADDRESS")?
        .as_deref()
        .unwrap_or("127.0.0.1")
        .parse::<IpAddr>()
        .context("PIIK_BIND_ADDRESS must be an IP address")?;
    Ok(SocketAddr::new(address, port))
}

#[tokio::main]
async fn run_server(command: ServerCommand) -> anyhow::Result<std::process::ExitCode> {
    let executable = std::env::current_exe().context("Locate the Server executable")?;
    let resources = executable.parent().context("Locate the Server directory")?;
    let directory = std::env::var_os("PIIK_DATA_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| resources.join("data"));
    match command {
        ServerCommand::Tunnel {
            trusted_proxies,
            web_dir,
            urls,
        } => {
            #[cfg(unix)]
            piik_native::raise_open_file_limit();
            let config = piik_server::tunnel_server::TunnelConfig::from_env_with(
                piik_server::tunnel_server::TunnelOverrides {
                    trusted_proxies,
                    web_dir,
                    urls,
                },
            )?;
            let listener = listen(listen_address()?)?;
            piik_server::tunnel_server::serve(
                listener,
                &directory,
                config,
                piik_native::shutdown_signal()?,
            )
            .await?;
            return Ok(std::process::ExitCode::SUCCESS);
        }
        ServerCommand::TunnelRevoke(target) => {
            match piik_server::tunnel_server::revoke_channel(&directory, &target).await? {
                piik_server::tunnel_server::RevokeOutcome::Revoked(id) => {
                    println!("Revoked tunnel channel {id}");
                    return Ok(std::process::ExitCode::SUCCESS);
                }
                piik_server::tunnel_server::RevokeOutcome::AlreadyRetired(id) => {
                    println!("Tunnel channel {id} is already retired");
                    return Ok(std::process::ExitCode::SUCCESS);
                }
                piik_server::tunnel_server::RevokeOutcome::NotFound(id) => {
                    eprintln!("Tunnel channel {id} was not found");
                    return Ok(std::process::ExitCode::from(1));
                }
            }
        }
        ServerCommand::OwnerLink => {
            println!("{}", owner_link::request(&directory).await?);
            return Ok(std::process::ExitCode::SUCCESS);
        }
        ServerCommand::CheckRelease(endpoint) => {
            let result = release::check_build(&endpoint).await;
            println!("{}", serde_json::to_string(&result)?);
            return Ok(std::process::ExitCode::from(result.exit_code()));
        }
        ServerCommand::Serve => {}
        ServerCommand::Version | ServerCommand::Help => unreachable!(),
    }
    validate_server_startup(&directory)?;
    #[cfg(unix)]
    piik_native::raise_open_file_limit();
    let room_creation_policy = enum_setting::<RoomCreationPolicy>("PIIK_ROOM_CREATION_POLICY")?;
    let hosting_mode = enum_setting::<HostingMode>("PIIK_HOSTING_MODE")?;
    let standby = enum_setting("PIIK_STANDBY_SCOPE")?.unwrap_or_default();
    let room_presence = setting("PIIK_ROOM_SCOPED_PRESENCE")?.as_deref().unwrap_or("false")
        .parse::<bool>().context("PIIK_ROOM_SCOPED_PRESENCE must be true or false")?;
    let mode = enum_setting::<TransitMode>("PIIK_SERVICE_TRANSIT")?.unwrap_or_default();
    let transit = TransitPolicy {
        screen: enum_setting("PIIK_SERVICE_TRANSIT_SCREEN")?.unwrap_or(mode),
        voice: enum_setting("PIIK_SERVICE_TRANSIT_VOICE")?.unwrap_or(mode),
        files: enum_setting("PIIK_SERVICE_TRANSIT_FILES")?.unwrap_or(mode),
    };
    let stop = piik_native::shutdown_signal()?;
    let address = listen_address()?;
    let invitation_origin = setting("PIIK_INVITATION_ORIGIN")?;
    // Existing domain data owns its keys; environment values seed a new domain.
    let owner = setting("PIIK_OWNER_KEY")?.unwrap_or_default();
    let origin = setting("PIIK_WEB_ORIGIN")?;
    let udp_port = setting("PIIK_UDP_PORT")?
        .map(|value| value.parse::<u16>())
        .transpose()
        .context("PIIK_UDP_PORT must be a port")?;
    let advertised = setting("PIIK_UDP_PUBLIC_ADDRESS")?
        .map(|value| value.parse::<SocketAddr>())
        .transpose()
        .context("PIIK_UDP_PUBLIC_ADDRESS must be an IP:port")?;
    let ice_servers = piik_server::ice_servers_from_environment()?;
    let frontend = std::env::var_os("PIIK_WEB_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| resources.join("web"));
    let asset_base = setting("PIIK_ASSET_BASE")?
        .as_deref()
        .map(web::parse_asset_base)
        .transpose()
        .context("Invalid PIIK_ASSET_BASE")?
        .flatten();
    let routes = web::frontend_with_assets(&frontend, asset_base.as_ref())
        .with_context(|| format!("Load Server frontend from {}", frontend.display()))?;
    let listener = listen(address)?;
    let bound = listener.local_addr()?;
    let origin = origin.unwrap_or_else(|| web::listener_origin(listener_client_address(bound), false));
    let udp_port = udp_port.unwrap_or(bound.port());
    ensure!(
        udp_port != 0,
        "PIIK_UDP_PORT must be a fixed nonzero port"
    );
    let mut addresses: Vec<IpAddr> = match std::env::var("PIIK_UDP_BIND_ADDRESS") {
        Ok(value) => {
            ensure!(
                !value.is_empty(),
                "PIIK_UDP_BIND_ADDRESS must not be empty"
            );
            tokio::net::lookup_host((value.as_str(), udp_port))
                .await
                .context("Resolve PIIK_UDP_BIND_ADDRESS to a local IP")?
                .map(|address| address.ip())
                .collect()
        }
        Err(std::env::VarError::NotPresent) => vec![
            std::net::Ipv4Addr::UNSPECIFIED.into(),
            std::net::Ipv6Addr::UNSPECIFIED.into(),
        ],
        Err(error) => return Err(error.into()),
    };
    addresses.sort_unstable();
    addresses.dedup();
    ensure!(
        !addresses.is_empty(),
        "PIIK_UDP_BIND_ADDRESS resolved to no IP addresses"
    );
    ensure!(
        advertised.is_none_or(|external| addresses
            .iter()
            .any(|ip| ip.is_ipv4() == external.is_ipv4())),
        "UDP public address has no listener of its family"
    );
    let bindings: Vec<_> = addresses
        .into_iter()
        .map(|ip| {
            (
                SocketAddr::new(ip, udp_port),
                advertised.filter(|external| external.is_ipv4() == ip.is_ipv4()),
            )
        })
        .collect();
    let udp = ServerUdp::bind(&bindings)?;
    let open_dir = directory.clone();
    let open_owner = owner.clone();
    let open_origin = origin.clone();
    let initial_policy = room_creation_policy.unwrap_or_default();
    let initial_mode = hosting_mode.unwrap_or_default();
    let state = tokio::task::spawn_blocking(move || {
        Domain::open_with_options(
            &open_dir,
            Some(&open_owner),
            open_origin,
            invitation_origin,
            ice_servers,
            initial_policy,
            Some(initial_mode),
        )
    })
    .await??;
    let (saved_policy, saved_mode) = state.channel_settings();
    warn_ignored_seed(
        "PIIK_ROOM_CREATION_POLICY",
        room_creation_policy,
        saved_policy,
    );
    warn_ignored_seed("PIIK_HOSTING_MODE", hosting_mode, saved_mode);
    state.set_standby_scope(standby);
    state.set_room_scoped_presence(room_presence);
    let operator = owner_link::Listener::bind(&directory, &state)?;
    println!("Piik Server: http://{bound}");
    println!("Web interface: {origin}/");
    release::startup_notice();
    let operator_domain = state.clone();
    // Keep accepting owner requests while serve_server awaits a restore or shutdown.
    tokio::select! {
        result = serve_server(listener, state, directory, routes, udp, transit, stop) => result?,
        never = owner_link::serve(operator, &operator_domain) => never,
    }
    Ok(std::process::ExitCode::SUCCESS)
}

#[cfg(test)]
mod cli_tests {
    use super::*;
    use std::ffi::OsString;

    fn parse(args: &[&str]) -> Result<ServerCommand, String> {
        parse_server_args(args.iter().map(OsString::from))
    }

    #[tokio::test]
    async fn listener_reports_the_bound_port_and_rejects_a_second_listener() {
        let listener = listen("127.0.0.1:0".parse().unwrap()).unwrap();
        let bound = listener.local_addr().unwrap();
        assert_ne!(bound.port(), 0);
        let error = listen(bound).unwrap_err();
        assert_eq!(error.to_string(), format!("Bind Server TCP {bound}"));
        assert!(error.downcast_ref::<std::io::Error>().is_some());
        let client = tokio::net::TcpStream::connect(bound).await.unwrap();
        let (_, peer) = listener.accept().await.unwrap();
        assert_eq!(client.local_addr().unwrap(), peer);
    }

    #[test]
    fn parses_supported_server_commands_and_rejects_invalid_args() {
        assert_eq!(parse(&[]), Ok(ServerCommand::Serve));
        assert_eq!(parse(&["owner-link"]), Ok(ServerCommand::OwnerLink));
        assert_eq!(
            parse(&["tunnel"]),
            Ok(ServerCommand::Tunnel {
                trusted_proxies: None,
                web_dir: None,
                urls: Vec::new(),
            })
        );
        assert_eq!(
            parse(&["tunnel", "--trusted-proxies", "127.0.0.1,::1"]),
            Ok(ServerCommand::Tunnel {
                trusted_proxies: Some("127.0.0.1,::1".into()),
                web_dir: None,
                urls: Vec::new(),
            })
        );
        assert_eq!(
            parse(&["tunnel", "--trusted-proxies=127.0.0.1,::1"]),
            Ok(ServerCommand::Tunnel {
                trusted_proxies: Some("127.0.0.1,::1".into()),
                web_dir: None,
                urls: Vec::new(),
            })
        );
        assert_eq!(
            parse(&["tunnel", "--web-dir", "/srv/piik/web"]),
            Ok(ServerCommand::Tunnel {
                trusted_proxies: None,
                web_dir: Some(PathBuf::from("/srv/piik/web")),
                urls: Vec::new(),
            })
        );
        assert_eq!(
            parse(&[
                "tunnel",
                "--web-dir=/srv/piik/web",
                "--tunnel-url",
                "服务公告=https://piik.cc/notice",
                "--tunnel-url=违规举报=./report.html",
                "--tunnel-url",
                "404=./offline.html",
                "--trusted-proxies=127.0.0.1",
            ]),
            Ok(ServerCommand::Tunnel {
                trusted_proxies: Some("127.0.0.1".into()),
                web_dir: Some(PathBuf::from("/srv/piik/web")),
                urls: vec![
                    "服务公告=https://piik.cc/notice".into(),
                    "违规举报=./report.html".into(),
                    "404=./offline.html".into(),
                ],
            })
        );
        assert_eq!(
            parse(&["tunnel", "--tunnel-url=https://piik.cc/about?a=1"]),
            Ok(ServerCommand::Tunnel {
                trusted_proxies: None,
                web_dir: None,
                urls: vec!["https://piik.cc/about?a=1".into()],
            })
        );
        assert_eq!(
            parse(&["tunnel", "revoke", "abcdefghijklmnop"]),
            Ok(ServerCommand::TunnelRevoke("abcdefghijklmnop".into()))
        );
        assert_eq!(
            parse(&["tunnel", "revoke", "https://abcdefghijklmnop.piik.cc"]),
            Ok(ServerCommand::TunnelRevoke(
                "https://abcdefghijklmnop.piik.cc".into()
            ))
        );
        assert_eq!(parse(&["--version"]), Ok(ServerCommand::Version));
        assert_eq!(parse(&["-V"]), Ok(ServerCommand::Version));
        assert_eq!(parse(&["--help"]), Ok(ServerCommand::Help));
        assert_eq!(parse(&["-h"]), Ok(ServerCommand::Help));
        assert_eq!(
            parse(&["--check-release"]),
            Ok(ServerCommand::CheckRelease(release::GITHUB_API.to_owned()))
        );
        assert_eq!(
            parse(&["--check-release", "--api-url", "https://example.test/latest"]),
            Ok(ServerCommand::CheckRelease("https://example.test/latest".into()))
        );
        assert_eq!(
            parse(&["--api-url", "https://example.test/latest", "--check-release"]),
            Ok(ServerCommand::CheckRelease("https://example.test/latest".into()))
        );
        for invalid in [
            &["--unknown"][..],
            &["--port", "8787"][..],
            &["owner-link", "extra"][..],
            &["tunnel", "extra"][..],
            &["tunnel", "revoke"][..],
            &["tunnel", "revoke", ""][..],
            &["tunnel", "revoke", "abcdefghijklmnop", "extra"][..],
            &["tunnel", "--trusted-proxies"][..],
            &["tunnel", "--trusted-proxies", ""][..],
            &["tunnel", "--trusted-proxies="][..],
            &["tunnel", "--trusted-proxies", "127.0.0.1", "--trusted-proxies", "::1"][..],
            &["tunnel", "--trusted-proxies=127.0.0.1", "--trusted-proxies=::1"][..],
            &["tunnel", "--web-dir"][..],
            &["tunnel", "--web-dir", ""][..],
            &["tunnel", "--web-dir", "--tunnel-url=https://a.test/"][..],
            &["tunnel", "--trusted-proxies", "--tunnel-url=https://a.test/"][..],
            &["tunnel", "--web-dir="][..],
            &["tunnel", "--web-dir", "/a", "--web-dir", "/b"][..],
            &["tunnel", "--web-dir=/a", "--web-dir=/b"][..],
            &["tunnel", "--tunnel-url"][..],
            &["tunnel", "--tunnel-url", ""][..],
            &["tunnel", "--tunnel-url", "--tunnel-url=https://a.test/"][..],
            &["tunnel", "--tunnel-url", "--web-dir=./assets"][..],
            &["tunnel", "--tunnel-url="][..],
            &["tunnel", "--tunnel-link", "https://a.test"][..],
            &["tunnel", "--about-url", "https://a.test"][..],
            &["--version", "--help"][..],
            &["--api-url", "https://example.test"][..],
            &["--check-release", "--api-url"][..],
            &["--check-release", "--check-release"][..],
        ] {
            assert!(parse(invalid).is_err(), "expected error for {invalid:?}");
        }
    }
}
