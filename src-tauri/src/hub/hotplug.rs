use super::*;

#[cfg(windows)]
pub(super) mod windows;

pub(super) fn matches(profile: &Value, original: &Value, candidate: &Value) -> bool {
    let hwid = original["hwid"].as_str().unwrap_or_default();
    // Composite adapters share one HWID and location across multiple UARTs.
    if profile["auto_reconnect"] != true
        || hwid.is_empty()
        || candidate["hwid"] != hwid
        || candidate["usb_interface"] != original["usb_interface"]
    {
        return false;
    }
    let key = &profile["match"];
    if config::has_serial(key["hwid_exact"].as_str().unwrap_or_default()) {
        return key["hwid_exact"] == hwid;
    }
    key["usb_location"].as_str().is_some_and(|location| {
        !location.trim().is_empty()
            && original["usb_location"] == location
            && candidate["usb_location"] == location
    })
}

impl Hub {
    pub async fn watch_devices(&self, shutdown: CancellationToken) -> Result<()> {
        let (tx, mut changes) = tokio::sync::mpsc::channel(1);
        #[cfg(windows)]
        windows::watch(tx, shutdown.clone());
        #[cfg(not(windows))]
        drop(tx);
        let mut previous = blocking(inventory).await.unwrap_or_default();
        let mut retry = tokio::time::interval(Duration::from_secs(2));
        loop {
            tokio::select! {
                _ = shutdown.cancelled() => return Ok(()),
                Some(()) = changes.recv() => {
                    // A single USB insertion can deliver multiple PnP broadcasts.
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    let _ = changes.try_recv();
                }
                _ = retry.tick() => {
                    if !changes.is_closed() && !self.opened().iter().any(|p| p.stopped.is_cancelled()) {
                        continue;
                    }
                }
            }
            let Ok(devices) = blocking(inventory).await else {
                continue;
            };
            if devices != previous {
                let reason = match devices.len().cmp(&previous.len()) {
                    std::cmp::Ordering::Greater => "arrival",
                    std::cmp::Ordering::Less => "removal",
                    std::cmp::Ordering::Equal => "refresh",
                };
                self.sessions
                    .events
                    .emit("devices_changed", "", json!({"reason":reason}));
            }
            self.reconnect(&devices, &shutdown, device::reopen).await;
            previous = devices;
        }
    }

    pub(super) async fn reconnect(
        &self,
        devices: &[Value],
        shutdown: &CancellationToken,
        create: impl Fn(&Value, &Config) -> Result<Arc<dyn Device>> + Copy + Send + 'static,
    ) {
        for old in self.opened() {
            let Some((profile, args)) = old.reconnect_args() else {
                continue;
            };
            let identity = old.identity();
            let mut candidates = devices.iter().filter(|d| matches(&profile, &identity, d));
            let Some(info) = candidates.next().filter(|_| candidates.next().is_none()) else {
                continue;
            };
            let req = Request {
                owner: "service".into(),
                cancel: shutdown.clone(),
                id: 0,
                received: Default::default(),
            };
            let target = info.clone();
            let result = self
                .open_device(
                    info,
                    devices,
                    &args,
                    &req,
                    move |_, config| create(&target, config),
                    Some(old),
                )
                .await;
            if let Ok(state) = result {
                if state["connected"] == true {
                    self.sessions.events.emit(
                        "auto_reconnected",
                        info["port"].as_str().unwrap(),
                        json!({"epoch":state["epoch"], "alias":state["profile_alias"]}),
                    );
                }
            }
        }
    }
}
