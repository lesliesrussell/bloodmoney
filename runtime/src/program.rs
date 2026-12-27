use wasmi::{Caller, Error, Linker, Module, Store, StoreLimits};

use crate::{decode_module, engine, limits, FUEL, MAX_HEX_BYTES};

const SLOTS: usize = 8;
const MAX_INPUT_WORDS: usize = 16;
const IMPORTS: &str = "env";

struct Invocation<'a> {
    limits: StoreLimits,
    input: &'a [u64],
    storage: [u64; SLOTS],
    available: u64,
    payout: Option<(u64, u64)>,
}

fn charge(caller: &mut Caller<'_, Invocation<'_>>, amount: u64) -> Result<(), Error> {
    let remaining = caller
        .get_fuel()?
        .checked_sub(amount)
        .ok_or_else(|| Error::new("host operation exhausted fuel"))?;
    caller.set_fuel(remaining)
}

fn register(linker: &mut Linker<Invocation<'_>>) -> Result<(), Error> {
    linker.func_wrap(
        IMPORTS,
        "bloodmoney_input_v1",
        |mut caller: Caller<'_, Invocation<'_>>, index: u32| {
            charge(&mut caller, 10)?;
            caller
                .data()
                .input
                .get(index as usize)
                .copied()
                .ok_or_else(|| Error::new("input index out of bounds"))
        },
    )?;
    linker.func_wrap(
        IMPORTS,
        "bloodmoney_load_v1",
        |mut caller: Caller<'_, Invocation<'_>>, slot: u32| {
            charge(&mut caller, 25)?;
            caller
                .data()
                .storage
                .get(slot as usize)
                .copied()
                .ok_or_else(|| Error::new("storage slot out of bounds"))
        },
    )?;
    linker.func_wrap(
        IMPORTS,
        "bloodmoney_store_v1",
        |mut caller: Caller<'_, Invocation<'_>>, slot: u32, value: u64| {
            charge(&mut caller, 50)?;
            let word = caller
                .data_mut()
                .storage
                .get_mut(slot as usize)
                .ok_or_else(|| Error::new("storage slot out of bounds"))?;
            *word = value;
            Ok::<(), Error>(())
        },
    )?;
    linker.func_wrap(
        IMPORTS,
        "bloodmoney_pay_v1",
        |mut caller: Caller<'_, Invocation<'_>>, recipient: u64, amount: u64| {
            charge(&mut caller, 100)?;
            let data = caller.data_mut();
            if recipient == 0 || amount == 0 || amount > data.available || data.payout.is_some() {
                return Err(Error::new("invalid vault payout"));
            }
            data.payout = Some((recipient, amount));
            Ok(())
        },
    )?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn invoke(
    mode: u32,
    hex: &[u8],
    input: &[u64],
    output: &mut [u64],
    caller: u64,
    deployer: u64,
    time: u64,
    attached: u64,
    available: u64,
    selector: u32,
) -> i32 {
    let Some(bytes) = decode_module(hex) else {
        return -2;
    };
    let engine = engine();
    let Ok(module) = Module::new(&engine, &bytes) else {
        return -2;
    };
    let mut linker = Linker::new(&engine);
    if register(&mut linker).is_err() {
        return -2;
    }

    let mut storage = [0; SLOTS];
    storage.copy_from_slice(&output[..SLOTS]);
    let mut store = Store::new(
        &engine,
        Invocation {
            limits: limits(),
            input,
            storage,
            available,
            payout: None,
        },
    );
    store.limiter(|state| &mut state.limits);
    if store.set_fuel(FUEL).is_err() {
        return -3;
    }
    #[allow(deprecated)]
    let Ok(pre) = linker.instantiate(&mut store, &module) else {
        return -2;
    };
    let Ok(instance) = pre.ensure_no_start(&mut store) else {
        return -2;
    };
    let Ok(entry) = instance
        .get_typed_func::<(u64, u64, u64, u64, u64, u32), u32>(&store, "bloodmoney_call_v1")
    else {
        return -2;
    };
    if mode == 1 {
        return 0;
    }

    match entry.call(
        &mut store,
        (caller, deployer, time, attached, available, selector),
    ) {
        Ok(1) => {
            let state = store.data();
            output[..SLOTS].copy_from_slice(&state.storage);
            let (recipient, amount) = state.payout.unwrap_or_default();
            output[SLOTS] = recipient;
            output[SLOTS + 1] = amount;
            1
        }
        Ok(0) => 0,
        Ok(_) => -4,
        Err(_) => -3,
    }
}

/// Buffers are borrowed from the ledger for this invocation only.
#[no_mangle]
pub unsafe extern "C" fn bloodmoney_program_v1(
    mode: u32,
    hex: *const u8,
    hex_len: usize,
    input: *const u64,
    input_len: usize,
    output: *mut u64,
    output_len: usize,
    caller: u64,
    deployer: u64,
    time: u64,
    attached: u64,
    available: u64,
    selector: u32,
) -> i32 {
    if hex.is_null()
        || hex_len > MAX_HEX_BYTES
        || input_len > MAX_INPUT_WORDS
        || (input.is_null() && input_len != 0)
        || output.is_null()
        || output_len != SLOTS + 2
    {
        return -2;
    }
    let hex = unsafe { std::slice::from_raw_parts(hex, hex_len) };
    let input = if input_len == 0 {
        &[]
    } else {
        unsafe { std::slice::from_raw_parts(input, input_len) }
    };
    let output = unsafe { std::slice::from_raw_parts_mut(output, output_len) };
    invoke(
        mode, hex, input, output, caller, deployer, time, attached, available, selector,
    )
}
