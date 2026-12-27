mod program;

use wasmi::{Config, Engine, Linker, Module, Store, StoreLimits, StoreLimitsBuilder};

const MAX_HEX_BYTES: usize = 128 * 1024;
const FUEL: u64 = 10_000;
const ENTRY: &str = "bloodmoney_settle_v1";

fn engine() -> Engine {
    let mut config = Config::default();
    config.consume_fuel(true).floats(false);
    Engine::new(&config)
}

fn limits() -> StoreLimits {
    StoreLimitsBuilder::new()
        .memory_size(2 * 1024 * 1024)
        .table_elements(64)
        .instances(1)
        .memories(1)
        .tables(1)
        .build()
}

fn decode_module(hex: &[u8]) -> Option<Vec<u8>> {
    if hex.len() > MAX_HEX_BYTES || hex.len() % 2 != 0 {
        return None;
    }
    hex.chunks_exact(2)
        .map(|pair| {
            fn digit(byte: u8) -> Option<u8> {
                match byte {
                    b'0'..=b'9' => Some(byte - b'0'),
                    b'a'..=b'f' => Some(byte - b'a' + 10),
                    _ => None,
                }
            }
            Some(digit(pair[0])? * 16 + digit(pair[1])?)
        })
        .collect()
}

fn run(
    mode: u32,
    hex: &[u8],
    caller: u64,
    time: u64,
    depositor: u64,
    deadline: u64,
    action: u32,
) -> i32 {
    let Some(bytes) = decode_module(hex) else {
        return -2;
    };
    let engine = engine();
    let Ok(module) = Module::new(&engine, &bytes) else {
        return -2;
    };
    if module.imports().next().is_some() {
        return -2;
    }

    let mut store = Store::new(&engine, limits());
    store.limiter(|limits: &mut StoreLimits| limits);
    if store.set_fuel(FUEL).is_err() {
        return -3;
    }
    let linker = Linker::new(&engine);
    #[allow(deprecated)]
    let Ok(pre_instance) = linker.instantiate(&mut store, &module) else {
        return -2;
    };
    let Ok(instance) = pre_instance.ensure_no_start(&mut store) else {
        return -2;
    };
    let Ok(entry) = instance.get_typed_func::<(u64, u64, u64, u64, u32), u32>(&store, ENTRY) else {
        return -2;
    };
    if mode == 1 {
        return 0;
    }
    match entry.call(&mut store, (caller, time, depositor, deadline, action)) {
        Ok(result @ 0..=2) => result as i32,
        Ok(_) => -4,
        Err(_) => -3,
    }
}

/// The host passes a readable module buffer of exactly `len` bytes.
#[no_mangle]
pub unsafe extern "C" fn bloodmoney_guest_v1(
    mode: u32,
    ptr: *const u8,
    len: usize,
    caller: u64,
    time: u64,
    depositor: u64,
    deadline: u64,
    action: u32,
) -> i32 {
    if mode == 0 {
        return 0;
    }
    if ptr.is_null() || len > MAX_HEX_BYTES {
        return -2;
    }
    let hex = unsafe { std::slice::from_raw_parts(ptr, len) };
    run(mode, hex, caller, time, depositor, deadline, action)
}
