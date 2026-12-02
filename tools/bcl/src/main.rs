use bcl::config::Config;
use bcl::log::Logger;
use std::time::Duration;

#[tokio::main]
async fn main() {
    let cfg = match Config::from_args(std::env::args().skip(1), |k| std::env::var(k).ok()) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("{e}");
            std::process::exit(2);
        }
    };
    let log = match Logger::open(cfg.log.as_deref()) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("bcl: can't open the log: {e}");
            std::process::exit(1);
        }
    };
    for n in &cfg.notes {
        eprintln!("{n}");
    }
    let watch = cfg.watch_parent;
    let mode = match (cfg.elide, cfg.fold) {
        (true, true) => "elision and folding on",
        (true, false) => "elision on, folding off",
        (false, true) => "elision off (folding waits for it)",
        _ => "pass-through; elision off",
    };
    let routes: Vec<String> = cfg.routes.iter().map(|r| format!("/{} -> {}", r.name, r.url())).collect();
    let (addr, server) = match bcl::proxy::start(cfg, log).await {
        Ok(s) => s,
        Err(e) => {
            eprintln!("bcl: can't listen: {e}");
            std::process::exit(1);
        }
    };
    eprintln!("bcl {} (phase 3, {mode}) on http://{addr}: {}", bcl::proxy::VERSION, routes.join(", "));
    #[cfg(unix)]
    if watch {
        let parent = std::os::unix::process::parent_id();
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(2)).await;
                if std::os::unix::process::parent_id() != parent {
                    eprintln!("bcl: the process that started it has gone; exiting");
                    std::process::exit(0);
                }
            }
        });
    }
    #[cfg(not(unix))]
    let _ = watch;
    tokio::select! {
        _ = server => {}
        _ = shutdown() => eprintln!("bcl: stopping"),
    }
}

async fn shutdown() {
    #[cfg(unix)]
    {
        let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).expect("SIGTERM handler");
        tokio::select! {
            _ = term.recv() => {}
            _ = tokio::signal::ctrl_c() => {}
        }
    }
    #[cfg(not(unix))]
    let _ = tokio::signal::ctrl_c().await;
}
