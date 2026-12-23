use super::{Config, Device, ErrorPayload, Result};
use serde_json::{json, Value};
use std::sync::Arc;
#[cfg(any(windows, test, feature = "test-loopback"))]
use std::time::Duration;
#[cfg(any(windows, test, feature = "test-loopback"))]
use tokio_util::sync::CancellationToken;

pub(crate) fn inventory() -> Result<Vec<Value>> {
    use serialport::SerialPortType;
    let mut rows = Vec::new();
    #[cfg(windows)]
    let topology = super::hotplug::windows::topology();
    for info in serialport::available_ports().map_err(|e| ErrorPayload::io("", e))? {
        let Ok(port) = super::name(&info.port_name) else {
            continue;
        };
        #[cfg(windows)]
        let entry = topology.get(&port);
        #[cfg(windows)]
        let (location, interface) = entry
            .map(|v| (v.location.as_deref(), v.interface))
            .unwrap_or_default();
        #[cfg(not(windows))]
        let (location, interface): (Option<&str>, Option<u8>) = (None, None);
        let (description, hwid) = match info.port_type {
            SerialPortType::UsbPort(usb) => {
                let mut id = format!("USB VID:PID={:04X}:{:04X}", usb.vid, usb.pid);
                #[cfg(windows)]
                let serial = usb
                    .serial_number
                    .filter(|_| entry.is_some_and(|v| v.unique));
                #[cfg(not(windows))]
                let serial = usb.serial_number;
                if let Some(serial) = serial.filter(|s| !s.is_empty()) {
                    id.push_str(&format!(" SER={serial}"));
                }
                (
                    usb.product
                        .or(usb.manufacturer)
                        .unwrap_or_else(|| "USB Serial Port".into()),
                    id,
                )
            }
            SerialPortType::BluetoothPort => (
                "Bluetooth Serial Port".to_owned(),
                format!("Bluetooth:{port}"),
            ),
            SerialPortType::PciPort => ("PCI Serial Port".to_owned(), format!("PCI:{port}")),
            _ => ("Serial Port".to_owned(), format!("Serial:{port}")),
        };
        let suffix = format!(" ({port})");
        let description = description.strip_suffix(&suffix).unwrap_or(&description);
        rows.push(
            json!({"port":port,"description":description,"hwid":hwid,"usb_location":location,"usb_interface":interface}),
        );
    }
    #[cfg(feature = "test-loopback")]
    {
        rows.retain(|p| p["port"] != "COM65535");
        rows.push(json!({"port":"COM65535","description":"Memory loopback","hwid":"USB VID:PID=0000:FFFF SER=LOOP","usb_location":null}));
    }
    rows.sort_by(|a, b| a["port"].as_str().cmp(&b["port"].as_str()));
    Ok(rows)
}

pub(super) fn open(name: &str, config: &Config) -> Result<Arc<dyn Device>> {
    open_checked(name, config, None)
}
pub(super) fn reopen(info: &Value, config: &Config) -> Result<Arc<dyn Device>> {
    open_checked(super::text(info, "port", None)?, config, Some(info))
}

fn open_checked(name: &str, config: &Config, expected: Option<&Value>) -> Result<Arc<dyn Device>> {
    #[cfg(feature = "test-loopback")]
    if name == "COM65535" {
        return Ok(Arc::new(Loopback::default()));
    }
    #[cfg(windows)]
    {
        Ok(Arc::new(
            windows::Serial::new(name, config, expected).map_err(|e| ErrorPayload::io(name, e))?,
        ))
    }
    #[cfg(not(windows))]
    {
        let _ = (config, expected);
        Err(ErrorPayload::io(name, "Opening COM ports requires Windows"))
    }
}

#[cfg(any(feature = "test-loopback", test))]
#[derive(Default)]
pub(super) struct Loopback {
    data: parking_lot::Mutex<(std::collections::VecDeque<u8>, bool)>,
    ready: parking_lot::Condvar,
}
#[cfg(any(feature = "test-loopback", test))]
impl Device for Loopback {
    fn read(&self, bytes: &mut [u8]) -> std::io::Result<usize> {
        let mut state = self.data.lock();
        while state.0.is_empty() && !state.1 {
            self.ready.wait(&mut state);
        }
        std::io::Read::read(&mut state.0, bytes)
    }
    fn write(&self, bytes: &[u8], _: Duration, _: &CancellationToken) -> std::io::Result<usize> {
        self.data.lock().0.extend(bytes);
        self.ready.notify_all();
        Ok(bytes.len())
    }
    fn cancel(&self) {
        self.data.lock().1 = true;
        self.ready.notify_all();
    }
}

#[cfg(any(windows, test))]
fn compute_timeouts(baudrate: u32) -> windows_sys::Win32::Devices::Communication::COMMTIMEOUTS {
    use windows_sys::Win32::Devices::Communication::COMMTIMEOUTS;
    let ms_per_byte = 12_000u32.div_ceil(baudrate.max(50)).max(1);
    COMMTIMEOUTS {
        ReadIntervalTimeout: u32::MAX,
        ReadTotalTimeoutMultiplier: u32::MAX,
        ReadTotalTimeoutConstant: 100,
        WriteTotalTimeoutMultiplier: ms_per_byte.saturating_mul(2).max(2),
        WriteTotalTimeoutConstant: 2_000,
    }
}

#[test]
fn timeout_formula_covers_slow_and_fast_drivers() {
    for baud in [50, 300, 1200, 9600, 115200, 1500000, 3000000, 4000000] {
        let t = compute_timeouts(baud);
        assert_eq!(t.WriteTotalTimeoutMultiplier, 12_000u32.div_ceil(baud) * 2);
        assert_eq!(t.ReadTotalTimeoutConstant, 100);
        assert_eq!(t.WriteTotalTimeoutConstant, 2000);
    }
}

#[cfg(windows)]
mod windows {
    use super::{compute_timeouts, CancellationToken, Config, Device, Duration};
    use std::io;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::{
        Devices::Communication::*,
        Foundation::{ERROR_IO_PENDING, GENERIC_READ, GENERIC_WRITE, INVALID_HANDLE_VALUE},
        Storage::FileSystem::{
            CreateFileW, ReadFile, WriteFile, FILE_FLAG_OVERLAPPED, OPEN_EXISTING,
        },
        System::{
            Threading::{CreateEventW, WaitForSingleObject},
            IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED},
        },
    };

    pub(super) struct Serial {
        file: OwnedHandle,
        cancelled: std::sync::atomic::AtomicBool,
        rx: OwnedHandle,
        tx: OwnedHandle,
    }

    fn event() -> io::Result<OwnedHandle> {
        let raw = unsafe { CreateEventW(null(), 1, 0, null()) };
        if raw.is_null() {
            return Err(io::Error::last_os_error());
        }
        Ok(unsafe { OwnedHandle::from_raw_handle(raw) })
    }

    fn configure(dcb: &mut DCB, config: &Config) {
        dcb.BaudRate = config.baudrate;
        dcb.ByteSize = config.bytesize;
        dcb.Parity = match config.parity.as_str() {
            "E" => EVENPARITY,
            "O" => ODDPARITY,
            "M" => MARKPARITY,
            "S" => SPACEPARITY,
            _ => NOPARITY,
        };
        dcb.StopBits = if config.stopbits == 1.5 {
            ONE5STOPBITS
        } else if config.stopbits == 2. {
            TWOSTOPBITS
        } else {
            ONESTOPBIT
        };
        dcb.XonChar = 0x11;
        dcb.XoffChar = 0x13;
        dcb.XonLim = 256;
        dcb.XoffLim = 256;
        // DCB stores fBinary, fParity, CTS, DTR, XON/XOFF and RTS as one packed DWORD.
        let hardware = config.flow_control == "rtscts";
        let rts = if hardware { 2 } else { u32::from(config.rts) };
        dcb._bitfield = 1
            | (u32::from(dcb.Parity != NOPARITY) << 1)
            | (u32::from(hardware) << 2)
            | (u32::from(config.dtr) << 4)
            | (if config.flow_control == "xonxoff" {
                3 << 8
            } else {
                0
            })
            | (rts << 12);
    }

    fn apply_serial_config(
        raw: windows_sys::Win32::Foundation::HANDLE,
        config: &Config,
    ) -> io::Result<()> {
        let mut dcb = DCB {
            DCBlength: size_of::<DCB>() as u32,
            ..Default::default()
        };
        if unsafe { GetCommState(raw, &mut dcb) } == 0 {
            return Err(io::Error::last_os_error());
        }
        configure(&mut dcb, config);
        if unsafe {
            SetCommState(raw, &dcb) == 0
                || SetCommTimeouts(raw, &compute_timeouts(config.baudrate)) == 0
        } {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    impl Serial {
        pub(super) fn new(
            name: &str,
            config: &Config,
            expected: Option<&super::Value>,
        ) -> io::Result<Self> {
            let path: Vec<u16> = format!(r"\\.\{name}").encode_utf16().chain([0]).collect();
            let raw = unsafe {
                CreateFileW(
                    path.as_ptr(),
                    GENERIC_READ | GENERIC_WRITE,
                    0,
                    null(),
                    OPEN_EXISTING,
                    FILE_FLAG_OVERLAPPED,
                    null_mut(),
                )
            };
            if raw == INVALID_HANDLE_VALUE {
                return Err(io::Error::last_os_error());
            }
            let file = unsafe { OwnedHandle::from_raw_handle(raw) };
            // Verify again under the exclusive handle before applying DTR/RTS to a reused COM number.
            if let Some(expected) = expected {
                if !super::inventory()
                    .map_err(|e| io::Error::other(e.to_string()))?
                    .iter()
                    .any(|d| {
                        d["port"] == name
                            && d["hwid"] == expected["hwid"]
                            && d["usb_location"] == expected["usb_location"]
                            && d["usb_interface"] == expected["usb_interface"]
                    })
                {
                    return Err(io::Error::other("USB device changed during reconnect"));
                }
            }
            if unsafe { SetupComm(raw, 131_072, 65_536) } == 0 {
                eprintln!(
                    "SetupComm warning for {name}: {}",
                    io::Error::last_os_error()
                );
            }
            apply_serial_config(raw, config)?;
            Ok(Self {
                file,
                cancelled: Default::default(),
                rx: event()?,
                tx: event()?,
            })
        }

        fn transfer(
            &self,
            event: &OwnedHandle,
            write: Option<(Duration, &CancellationToken)>,
            start: impl FnOnce(*mut OVERLAPPED) -> i32,
        ) -> io::Result<usize> {
            if self.cancelled.load(std::sync::atomic::Ordering::Acquire)
                || write.is_some_and(|(_, c)| c.is_cancelled())
            {
                return Err(io::Error::from(io::ErrorKind::Interrupted));
            }
            let mut operation = OVERLAPPED {
                hEvent: event.as_raw_handle(),
                ..Default::default()
            };
            if start(&mut operation) == 0 {
                let error = io::Error::last_os_error();
                if error.raw_os_error() != Some(ERROR_IO_PENDING as i32) {
                    return Err(error);
                }
            }
            // Close the race between CancelIoEx and submission of this OVERLAPPED.
            if self.cancelled.load(std::sync::atomic::Ordering::Acquire) {
                unsafe {
                    CancelIoEx(self.file.as_raw_handle(), &operation);
                }
            }
            if let Some((timeout, cancel)) = write {
                let start = std::time::Instant::now();
                while unsafe { WaitForSingleObject(operation.hEvent, 100) }
                    == windows_sys::Win32::Foundation::WAIT_TIMEOUT
                {
                    if cancel.is_cancelled() || start.elapsed() >= timeout {
                        unsafe {
                            CancelIoEx(self.file.as_raw_handle(), &operation);
                        }
                        break;
                    }
                }
            }
            // The buffer and OVERLAPPED stay alive until this specific transfer completes.
            let mut count = 0;
            if unsafe { GetOverlappedResult(self.file.as_raw_handle(), &operation, &mut count, 1) }
                == 0
            {
                return Err(io::Error::last_os_error());
            }
            Ok(count as usize)
        }
    }

    impl Device for Serial {
        fn read(&self, bytes: &mut [u8]) -> io::Result<usize> {
            self.transfer(&self.rx, None, |op| unsafe {
                ReadFile(
                    self.file.as_raw_handle(),
                    bytes.as_mut_ptr(),
                    bytes.len() as u32,
                    null_mut(),
                    op,
                )
            })
        }

        fn write(
            &self,
            bytes: &[u8],
            timeout: Duration,
            cancel: &CancellationToken,
        ) -> io::Result<usize> {
            self.transfer(&self.tx, Some((timeout, cancel)), |op| unsafe {
                WriteFile(
                    self.file.as_raw_handle(),
                    bytes.as_ptr(),
                    bytes.len() as u32,
                    null_mut(),
                    op,
                )
            })
        }

        fn configure(&self, config: &Config) -> io::Result<()> {
            apply_serial_config(self.file.as_raw_handle(), config)
        }
        fn control(&self, dtr: Option<bool>, rts: Option<bool>) -> io::Result<()> {
            for flag in [
                dtr.map(|b| if b { SETDTR } else { CLRDTR }),
                rts.map(|b| if b { SETRTS } else { CLRRTS }),
            ]
            .into_iter()
            .flatten()
            {
                if unsafe { EscapeCommFunction(self.file.as_raw_handle(), flag) } == 0 {
                    return Err(io::Error::last_os_error());
                }
            }
            Ok(())
        }
        fn set_break(&self, active: bool) -> io::Result<()> {
            let raw = self.file.as_raw_handle();
            if unsafe {
                if active {
                    SetCommBreak(raw)
                } else {
                    ClearCommBreak(raw)
                }
            } == 0
            {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        }
        fn cancel(&self) {
            self.cancelled
                .store(true, std::sync::atomic::Ordering::Release);
            unsafe {
                CancelIoEx(self.file.as_raw_handle(), null());
            }
        }
    }

    #[test]
    fn windows_serial_settings_are_replaced_not_inherited() {
        let mut dcb = DCB::default();
        let mut config = Config {
            parity: "M".into(),
            bytesize: 5,
            stopbits: 1.5,
            dtr: true,
            flow_control: "rtscts".into(),
            ..Config::default()
        };
        configure(&mut dcb, &config);
        assert_eq!(
            (dcb.ByteSize, dcb.Parity, dcb.StopBits),
            (5, MARKPARITY, ONE5STOPBITS)
        );
        assert_eq!(dcb._bitfield, 0x2017);
        config.flow_control = "xonxoff".into();
        config.rts = true;
        configure(&mut dcb, &config);
        assert_eq!(dcb._bitfield, 0x1313);
        configure(&mut dcb, &Config::default());
        assert_eq!(dcb._bitfield, 1);
    }
}
