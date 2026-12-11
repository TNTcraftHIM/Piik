use anyhow::{ensure, Context};
use piik_core::{
    host::{TransitMode, TransitPolicy},
    wire::{HostingMode, RoomCreationPolicy},
};
use piik_native::peer::server_udp::ServerUdp;
use piik_server::{
    domain::Domain, listener_client_address, serve_server_with_tls, tls_mux, turn::TurnService, web,
};
use serde::de::{value::StrDeserializer, DeserializeOwned};
use std::{
    net::{IpAddr, SocketAddr},
    path::PathBuf,
    sync::Arc,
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

fn enum_setting<T: DeserializeOwned>(key: &str, default: T) -> anyhow::Result<T> {
    match std::env::var(key) {
        Ok(value) => T::deserialize(StrDeserializer::<serde::de::value::Error>::new(&value))
            .with_context(|| format!("Invalid {key}")),
        Err(std::env::VarError::NotPresent) => Ok(default),
        Err(error) => Err(error).with_context(|| format!("Read {key}")),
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
  piik-server --check-release [--api-url <endpoint>]
  piik-server --version | -V
  piik-server --help | -h

Environment variables:
  PIIK_PORT                    TCP port (default: 8787)
  PIIK_BIND_ADDRESS            TCP bind IP (default: 127.0.0.1)
  PIIK_DATA_DIR                Persistent data directory (default: <exe-dir>/data)
  PIIK_WEB_DIR                 Static Web directory (default: <exe-dir>/web)
  PIIK_WEB_ORIGIN              Public Web origin (e.g. https://share.example.com)
  PIIK_INVITATION_ORIGIN       Optional separate public invitation origin
  PIIK_OWNER_KEY               Bootstrap owner key for a new channel
  PIIK_HOSTING_MODE            New channel hosting mode: lightweight | hosted
  PIIK_ROOM_CREATION_POLICY    New channel policy: ordinary | invite_only | owner_only
  PIIK_SERVICE_TRANSIT         Server forwarding: off | auto | required
  PIIK_UDP_PORT                Direct media UDP port (default: TCP port)
  PIIK_UDP_BIND_ADDRESS        Direct media UDP bind IP or hostname
  PIIK_UDP_PUBLIC_ADDRESS      Advertised media UDP IP:port
  PIIK_STUN_OBSERVER_PORTS     Optional self-hosted dual-port RFC 5780 STUN observer (port1,port2)
  PIIK_ICE_SERVERS             WebRTC ICE servers JSON array
  PIIK_TLS_CERT                TLS certificate chain PEM file (enables HTTPS/WSS/TURNS)
  PIIK_TLS_KEY                 TLS private key PEM file (requires PIIK_TLS_CERT)";

#[derive(Debug, PartialEq, Eq)]
enum ServerCommand {
    Serve,
    OwnerLink,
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

#[tokio::main]
async fn run_server(command: ServerCommand) -> anyhow::Result<std::process::ExitCode> {
    let executable = std::env::current_exe().context("Locate the Server executable")?;
    let resources = executable.parent().context("Locate the Server directory")?;
    let directory = std::env::var_os("PIIK_DATA_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| resources.join("data"));
    match command {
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
    let room_creation_policy = enum_setting(
        "PIIK_ROOM_CREATION_POLICY",
        RoomCreationPolicy::Ordinary,
    )?;
    let hosting_mode = enum_setting("PIIK_HOSTING_MODE", HostingMode::Lightweight)?;
    let mode = enum_setting("PIIK_SERVICE_TRANSIT", TransitMode::Off)?;
    let transit = TransitPolicy {
        screen: enum_setting("PIIK_SERVICE_TRANSIT_SCREEN", mode)?,
        voice: enum_setting("PIIK_SERVICE_TRANSIT_VOICE", mode)?,
        files: enum_setting("PIIK_SERVICE_TRANSIT_FILES", mode)?,
    };
    let stop = piik_native::shutdown_signal()?;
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
    let stun_observer_ports = setting("PIIK_STUN_OBSERVER_PORTS")?
        .as_deref()
        .map(piik_server::stun_observer::parse_ports)
        .transpose()?;
    let tls_cert = std::env::var_os("PIIK_TLS_CERT").map(PathBuf::from);
    let tls_key = std::env::var_os("PIIK_TLS_KEY").map(PathBuf::from);
    let tls_config = match (tls_cert, tls_key) {
        (Some(cert), Some(key)) => Some(tls_mux::load_pem_server_config(&cert, &key)?),
        (None, None) => None,
        _ => anyhow::bail!("PIIK_TLS_CERT and PIIK_TLS_KEY must both be set"),
    };
    let mut ice_servers = piik_server::ice_servers_from_environment()?;
    let frontend = std::env::var_os("PIIK_WEB_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| resources.join("web"));
    let routes = web::frontend(&frontend)
        .with_context(|| format!("Load Server frontend from {}", frontend.display()))?;
    let listener = tokio::net::TcpListener::bind((address, port)).await?;
    let bound = listener.local_addr()?;
    let scheme = if tls_config.is_some() { "https" } else { "http" };
    let origin = origin.unwrap_or_else(|| default_origin(scheme, listener_client_address(bound)));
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
        .iter()
        .copied()
        .map(|ip| {
            (
                SocketAddr::new(ip, udp_port),
                advertised.filter(|external| external.is_ipv4() == ip.is_ipv4()),
            )
        })
        .collect();
    let udp = ServerUdp::bind(&bindings)?;
    let _stun_observer = if let Some(ports) = stun_observer_ports {
        let bind_v4 = piik_server::stun_observer::select_ipv4_bind(&addresses)?;
        let advertised_v4 = advertised.and_then(|addr| match addr.ip() {
            IpAddr::V4(v4) => Some(v4),
            IpAddr::V6(_) => None,
        });
        let observer = piik_server::stun_observer::StunObserver::bind(bind_v4, ports, advertised_v4)
            .await
            .context("Start optional RFC 5780 STUN observer")?;
        if let Some(stun_url) = piik_server::stun_observer::public_stun_url(
            &origin,
            invitation_origin.as_deref(),
            advertised,
            observer.ports().0,
        ) {
            piik_server::stun_observer::prepend_ice_server(&mut ice_servers, stun_url);
        }
        Some(observer)
    } else {
        None
    };
    let state = Domain::open_with_options(
        &directory,
        Some(&owner),
        origin.clone(),
        invitation_origin.clone(),
        ice_servers,
        room_creation_policy,
        Some(hosting_mode),
    )?;
    if tls_config.is_some() {
        if let Some(public_url) =
            turn_public_url(&origin, invitation_origin.as_deref(), bound.port())
        {
            let turn = TurnService::new(public_url, advertised.map(|addr| addr.ip()), false)?;
            state.set_turn(Some(Arc::new(turn)));
        }
    }
    let operator = owner_link::Listener::bind(&directory)?;
    println!("Piik Server: {scheme}://{bound}");
    println!("Web interface: {origin}/");
    release::startup_notice();
    let operator_domain = state.clone();
    let (stop_server, operator_stopped) = tokio::sync::oneshot::channel();
    let server = serve_server_with_tls(
        listener,
        tls_config,
        state,
        directory,
        routes,
        udp,
        transit,
        async {
            tokio::select! {
                _ = stop => {},
                _ = operator_stopped => {},
            }
        },
    );
    tokio::pin!(server);
    tokio::select! {
        result = owner_link::serve(operator, &operator_domain) => {
            let _ = stop_server.send(());
            let shutdown = server.await;
            result.context("Serve the local owner link")?;
            shutdown?;
        }
        result = &mut server => result?,
    }
    Ok(std::process::ExitCode::SUCCESS)
}

fn default_origin(scheme: &str, address: SocketAddr) -> String {
    let default_port = if scheme == "https" { 443 } else { 80 };
    if address.port() == default_port {
        match address.ip() {
            IpAddr::V4(ip) => format!("{scheme}://{ip}"),
            IpAddr::V6(ip) => format!("{scheme}://[{ip}]"),
        }
    } else {
        format!("{scheme}://{address}")
    }
}

fn turn_public_url(origin: &str, invitation_origin: Option<&str>, bound_port: u16) -> Option<String> {
    let source = invitation_origin
        .and_then(|value| url::Url::parse(value).ok())
        .filter(|url| url.scheme() == "https")
        .or_else(|| {
            url::Url::parse(origin)
                .ok()
                .filter(|url| url.scheme() == "https")
        })?;
    let host = source.host_str()?;
    let port = source.port_or_known_default().unwrap_or(bound_port);
    Some(format!("turns:{host}:{port}?transport=tcp"))
}

#[cfg(test)]
mod cli_tests {
    use super::*;
    use std::ffi::OsString;

    fn parse(args: &[&str]) -> Result<ServerCommand, String> {
        parse_server_args(args.iter().map(OsString::from))
    }

    #[test]
    fn parses_supported_server_commands_and_rejects_invalid_args() {
        assert_eq!(parse(&[]), Ok(ServerCommand::Serve));
        assert_eq!(parse(&["owner-link"]), Ok(ServerCommand::OwnerLink));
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
            &["--version", "--help"][..],
            &["--api-url", "https://example.test"][..],
            &["--check-release", "--api-url"][..],
            &["--check-release", "--check-release"][..],
        ] {
            assert!(parse(invalid).is_err(), "expected error for {invalid:?}");
        }
    }
}
