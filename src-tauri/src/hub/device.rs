use super::{Config, Device, Result};
use serde_json::{json, Value};
use std::sync::Arc;

pub(super) fn inventory() -> Result<Vec<Value>> {
    use serialport::SerialPortType;
    let mut rows = Vec::new();
    for info in serialport::available_ports().map_err(|e| e.to_string())? {
        let Ok(port) = super::name(&info.port_name) else {
            continue;
        };
        let (description, hwid) = match info.port_type {
            SerialPortType::UsbPort(usb) => {
                let mut id = format!("USB VID:PID={:04X}:{:04X}", usb.vid, usb.pid);
                if let Some(serial) = usb.serial_number {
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
            _ => ("通信端口".to_owned(), format!("Serial:{port}")),
        };
        let suffix = format!(" ({port})");
        let description = description.strip_suffix(&suffix).unwrap_or(&description);
        rows.push(json!({"port":port,"description":description,"hwid":hwid}));
    }
    Ok(rows)
}

#[cfg(not(windows))]
pub(super) fn open(_name: &str, _config: &Config) -> Result<Arc<dyn Device>> {
    Err("Opening COM ports requires Windows".into())
}

#[cfg(windows)]
pub(super) fn open(name: &str, config: &Config) -> Result<Arc<dyn Device>> {
    let handle =
        windows::Serial::new(name, config).map_err(|e| format!("Cannot open {name}: {e}"))?;
    Ok(Arc::new(handle))
}

#[cfg(windows)]
mod windows {
    use super::{Config, Device};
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
            Threading::CreateEventW,
            IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED},
        },
    };

    pub(super) struct Serial {
        file: OwnedHandle,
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

    impl Serial {
        pub(super) fn new(name: &str, config: &Config) -> io::Result<Self> {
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
            let mut dcb = DCB {
                DCBlength: size_of::<DCB>() as u32,
                ..Default::default()
            };
            if unsafe { GetCommState(raw, &mut dcb) } == 0 {
                return Err(io::Error::last_os_error());
            }
            configure(&mut dcb, config);
            // Drain queued bytes immediately, otherwise wait for only the first byte.
            let timeouts = COMMTIMEOUTS {
                ReadIntervalTimeout: u32::MAX,
                ReadTotalTimeoutMultiplier: u32::MAX,
                ReadTotalTimeoutConstant: 100,
                WriteTotalTimeoutMultiplier: 0,
                WriteTotalTimeoutConstant: 1000,
            };
            if unsafe { SetCommState(raw, &dcb) == 0 || SetCommTimeouts(raw, &timeouts) == 0 } {
                return Err(io::Error::last_os_error());
            }
            Ok(Self {
                file,
                rx: event()?,
                tx: event()?,
            })
        }

        fn transfer(
            &self,
            event: &OwnedHandle,
            start: impl FnOnce(*mut OVERLAPPED) -> i32,
        ) -> io::Result<usize> {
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
            self.transfer(&self.rx, |op| unsafe {
                ReadFile(
                    self.file.as_raw_handle(),
                    bytes.as_mut_ptr(),
                    bytes.len() as u32,
                    null_mut(),
                    op,
                )
            })
        }

        fn write(&self, bytes: &[u8]) -> io::Result<usize> {
            self.transfer(&self.tx, |op| unsafe {
                WriteFile(
                    self.file.as_raw_handle(),
                    bytes.as_ptr(),
                    bytes.len() as u32,
                    null_mut(),
                    op,
                )
            })
        }

        fn cancel(&self) {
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
