use std::collections::BTreeMap;
use std::ptr::{null, null_mut};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use windows_sys::{
    core::w,
    Win32::{
        Devices::{DeviceAndDriverInstallation::*, Properties::*},
        Foundation::{DEVPROPKEY, HWND, INVALID_HANDLE_VALUE, LPARAM, LRESULT, WPARAM},
        System::{LibraryLoader::GetModuleHandleW, Registry::*},
        UI::WindowsAndMessaging::*,
    },
};

pub(crate) struct UsbInfo {
    pub location: Option<String>,
    pub interface: Option<u8>,
    pub unique: bool,
}

fn property(node: u32, key: &DEVPROPKEY) -> Option<String> {
    let mut buf = [0u16; 512];
    let mut size = size_of_val(&buf) as u32;
    let mut kind = 0;
    let rc = unsafe {
        CM_Get_DevNode_PropertyW(node, key, &mut kind, buf.as_mut_ptr().cast(), &mut size, 0)
    };
    if rc != CR_SUCCESS || kind != DEVPROP_TYPE_STRING {
        return None;
    }
    let value = String::from_utf16_lossy(&buf);
    let value = value.trim_end_matches('\0').trim();
    (!value.is_empty()).then(|| value.to_owned())
}

fn port_name(list: HDEVINFO, info: &SP_DEVINFO_DATA) -> Option<String> {
    let key = unsafe {
        SetupDiOpenDevRegKey(list, info, DICS_FLAG_GLOBAL, 0, DIREG_DEV, KEY_QUERY_VALUE)
    };
    if key == INVALID_HANDLE_VALUE {
        return None;
    }
    let mut buf = [0u16; 32];
    let mut size = size_of_val(&buf) as u32;
    let mut kind = 0;
    let result = unsafe {
        let rc = RegQueryValueExW(
            key,
            w!("PortName"),
            null(),
            &mut kind,
            buf.as_mut_ptr().cast(),
            &mut size,
        );
        RegCloseKey(key);
        rc
    };
    (result == 0 && kind == REG_SZ).then(|| {
        String::from_utf16_lossy(&buf)
            .trim_end_matches('\0')
            .to_ascii_uppercase()
    })
}

pub(crate) fn topology() -> BTreeMap<String, UsbInfo> {
    let mut devices = BTreeMap::new();
    for class in [GUID_DEVCLASS_PORTS, GUID_DEVCLASS_MODEM] {
        let list = unsafe { SetupDiGetClassDevsW(&class, null(), null_mut(), DIGCF_PRESENT) };
        if list == INVALID_HANDLE_VALUE as isize {
            continue;
        }
        let mut info = SP_DEVINFO_DATA {
            cbSize: size_of::<SP_DEVINFO_DATA>() as u32,
            ..Default::default()
        };
        for index in 0.. {
            if unsafe { SetupDiEnumDeviceInfo(list, index, &mut info) } == 0 {
                break;
            }
            let Some(port) = port_name(list, &info) else {
                continue;
            };
            let mut node = info.DevInst;
            let mut instance = property(node, &DEVPKEY_Device_InstanceId).unwrap_or_default();
            let interface = instance
                .split_once("&MI_")
                .and_then(|(_, tail)| u8::from_str_radix(tail.get(..2)?, 16).ok());
            if interface.is_some()
                && unsafe { CM_Get_Parent(&mut node, info.DevInst, 0) } == CR_SUCCESS
            {
                instance = property(node, &DEVPKEY_Device_InstanceId).unwrap_or_default();
            }
            if !instance.contains("VID_") {
                continue;
            }
            // serialport can mistake the first digit of a generated USB instance ID (6&...&0) for a serial.
            let unique = instance
                .rsplit_once('\\')
                .is_some_and(|(_, id)| !id.contains('&'));
            let location = property(info.DevInst, &DEVPKEY_Device_LocationInfo)
                .or_else(|| property(node, &DEVPKEY_Device_LocationInfo));
            devices.insert(
                port,
                UsbInfo {
                    location,
                    unique,
                    interface,
                },
            );
        }
        unsafe { SetupDiDestroyDeviceInfoList(list) };
    }
    devices
}

unsafe extern "system" fn dispatch(hwnd: HWND, msg: u32, code: WPARAM, data: LPARAM) -> LRESULT {
    if msg == WM_DEVICECHANGE
        && matches!(
            code as u32,
            DBT_DEVICEARRIVAL | DBT_DEVICEREMOVECOMPLETE | DBT_DEVNODES_CHANGED
        )
    {
        // Keep system-wide synchronous broadcasts independent of SetupAPI and the async runtime.
        PostMessageW(hwnd, WM_APP, 0, 0);
        return 1;
    }
    if msg == WM_DESTROY {
        PostQuitMessage(0);
    }
    DefWindowProcW(hwnd, msg, code, data)
}

pub(in crate::hub) fn watch(tx: mpsc::Sender<()>, stop: CancellationToken) {
    let result = std::thread::Builder::new()
        .name("devices".into())
        .spawn(move || unsafe {
            let class = WNDCLASSW {
                hInstance: GetModuleHandleW(null()),
                lpszClassName: w!("SerialDuo.DeviceChange"),
                lpfnWndProc: Some(dispatch),
                ..Default::default()
            };
            if RegisterClassW(&class) == 0 {
                return;
            }
            // WM_DEVICECHANGE broadcasts require a top-level window, even in headless mode.
            let hwnd = CreateWindowExW(
                0,
                class.lpszClassName,
                null(),
                0,
                0,
                0,
                0,
                0,
                null_mut(),
                null_mut(),
                class.hInstance,
                null(),
            );
            if !hwnd.is_null() {
                if SetTimer(hwnd, 1, 1000, None) != 0 {
                    let mut msg = MSG::default();
                    while !stop.is_cancelled()
                        && !tx.is_closed()
                        && GetMessageW(&mut msg, null_mut(), 0, 0) > 0
                    {
                        if msg.message == WM_APP {
                            let _ = tx.try_send(());
                        } else {
                            DispatchMessageW(&msg);
                        }
                    }
                }
                DestroyWindow(hwnd);
            }
            UnregisterClassW(class.lpszClassName, class.hInstance);
        });
    if let Err(error) = result {
        eprintln!("Cannot watch device changes: {error}");
    }
}
