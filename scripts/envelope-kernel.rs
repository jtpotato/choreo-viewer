#![no_std]

use core::arch::wasm32::*;
use core::cell::UnsafeCell;
use core::panic::PanicInfo;
use core::ptr;
use core::sync::atomic::{AtomicU32, Ordering};

#[panic_handler]
fn panic(_info: &PanicInfo) -> ! {
    unreachable()
}

const SLOT_COUNT: usize = 4;
const INPUT_CAP: usize = 49152;
const FRAME_OUT_CAP: usize = 1024;
const CHUNK_FRAME_CAP: usize = 1020;
const MIN_FRAME: usize = 32;
const MAX_FRAME: usize = 1024;
const MAX_M: usize = MAX_FRAME / 2;
const TABLE_LEN: usize = MAX_FRAME / 2 + 1;
const TABLE_BYTES: usize = (TABLE_LEN * 4 + 15) & !15;
const MAX_BINS: usize = MAX_M + 1;
const BIN_BYTES: usize = (MAX_BINS * 4 + 15) & !15;
const REV_BYTES: usize = (MAX_BINS * 2 + 15) & !15;

const OFF_INPUT: usize = 0;
const OFF_FLUX: usize = OFF_INPUT + INPUT_CAP * 4;
const OFF_LEVEL: usize = OFF_FLUX + FRAME_OUT_CAP * 4;
const OFF_WINDOW: usize = OFF_LEVEL + FRAME_OUT_CAP * 4;
const OFF_COS: usize = OFF_WINDOW + MAX_FRAME * 4;
const OFF_SIN: usize = OFF_COS + TABLE_BYTES;
const OFF_WEIGHTS: usize = OFF_SIN + TABLE_BYTES;
const OFF_PREV: usize = OFF_WEIGHTS + BIN_BYTES;
const OFF_REV: usize = OFF_PREV + BIN_BYTES;
const OFF_ZR: usize = (OFF_REV + REV_BYTES + 15) & !15;
const OFF_ZI: usize = OFF_ZR + MAX_M * 4 * 4;
const OFF_PARAMS: usize = OFF_ZI + MAX_M * 4 * 4;
const SLOT_STRIDE: usize = (OFF_PARAMS + 32 + 15) & !15;

const PARAM_FRAME_SIZE: usize = 0;
const PARAM_HOP: usize = 1;
const PARAM_MAX_BIN: usize = 2;
const PARAM_M: usize = 3;
const PARAM_CHUNK_FRAMES: usize = 5;
const PARAM_SCALE: usize = 6;
const PARAM_READY: usize = 7;
const READY_MAGIC: i32 = 0x454e_564b;

#[derive(Clone, Copy)]
#[repr(C, align(16))]
struct Slot([u8; SLOT_STRIDE]);

struct Arena(UnsafeCell<[Slot; SLOT_COUNT]>);

unsafe impl Sync for Arena {}

const EMPTY_SLOT: Slot = Slot([0; SLOT_STRIDE]);
static ARENA: Arena = Arena(UnsafeCell::new([EMPTY_SLOT; SLOT_COUNT]));
static USED: AtomicU32 = AtomicU32::new(0);

fn slot_index(slot: i32) -> Option<usize> {
    if slot < 0 {
        return None;
    }
    let index = slot as usize;
    if index >= SLOT_COUNT {
        return None;
    }
    Some(index)
}

fn slot_raw(slot: i32) -> Option<*mut Slot> {
    let index = slot_index(slot)?;
    if USED.load(Ordering::Relaxed) & (1u32 << index) == 0 {
        return None;
    }
    Some(unsafe { ARENA.0.get().cast::<Slot>().add(index) })
}

fn slot_base(slot: i32) -> Option<*mut u8> {
    let raw = slot_raw(slot)?;
    Some(unsafe { ptr::addr_of_mut!((*raw).0) as *mut u8 })
}

fn offset_ptr<T>(base: *mut u8, offset: usize) -> *mut T {
    unsafe { base.add(offset) as *mut T }
}

fn slot_f32_ptr(slot: i32, offset: usize) -> *mut f32 {
    match slot_base(slot) {
        Some(base) => offset_ptr::<f32>(base, offset),
        None => ptr::null_mut(),
    }
}

fn valid_frame_size(frame_size: i32) -> Option<usize> {
    if frame_size < MIN_FRAME as i32 || frame_size > MAX_FRAME as i32 {
        return None;
    }
    let size = frame_size as usize;
    if !size.is_power_of_two() {
        return None;
    }
    Some(size)
}

fn chunk_frames_for(frame_size: usize, hop: usize) -> usize {
    if frame_size >= INPUT_CAP || hop == 0 {
        return 0;
    }
    let fit = (INPUT_CAP - frame_size) / hop + 1;
    let capped = if fit < CHUNK_FRAME_CAP { fit } else { CHUNK_FRAME_CAP };
    capped & !3
}

#[no_mangle]
pub extern "C" fn alloc_slot() -> i32 {
    let mut index = 0;
    while index < SLOT_COUNT {
        let bit = 1u32 << index;
        if USED.fetch_or(bit, Ordering::Relaxed) & bit == 0 {
            return index as i32;
        }
        index += 1;
    }
    -1
}

#[no_mangle]
pub extern "C" fn release_slot(slot: i32) -> i32 {
    let Some(index) = slot_index(slot) else {
        return -1;
    };
    let bit = 1u32 << index;
    if USED.load(Ordering::Relaxed) & bit == 0 {
        return -1;
    }
    if let Some(base) = slot_base(slot) {
        let params = offset_ptr::<i32>(base, OFF_PARAMS);
        unsafe { *params.add(PARAM_READY) = 0; }
    }
    USED.fetch_and(!bit, Ordering::Relaxed);
    0
}

#[no_mangle]
pub extern "C" fn input_ptr(slot: i32) -> *mut f32 {
    slot_f32_ptr(slot, OFF_INPUT)
}

#[no_mangle]
pub extern "C" fn flux_ptr(slot: i32) -> *mut f32 {
    slot_f32_ptr(slot, OFF_FLUX)
}

#[no_mangle]
pub extern "C" fn level_ptr(slot: i32) -> *mut f32 {
    slot_f32_ptr(slot, OFF_LEVEL)
}

#[no_mangle]
pub extern "C" fn window_ptr(slot: i32) -> *mut f32 {
    slot_f32_ptr(slot, OFF_WINDOW)
}

#[no_mangle]
pub extern "C" fn cos_ptr(slot: i32) -> *mut f32 {
    slot_f32_ptr(slot, OFF_COS)
}

#[no_mangle]
pub extern "C" fn sin_ptr(slot: i32) -> *mut f32 {
    slot_f32_ptr(slot, OFF_SIN)
}

#[no_mangle]
pub extern "C" fn weights_ptr(slot: i32) -> *mut f32 {
    slot_f32_ptr(slot, OFF_WEIGHTS)
}

#[no_mangle]
pub extern "C" fn scale_ptr(slot: i32) -> *mut f32 {
    slot_f32_ptr(slot, OFF_PARAMS + PARAM_SCALE * 4)
}

#[no_mangle]
pub extern "C" fn input_capacity() -> i32 {
    INPUT_CAP as i32
}

#[no_mangle]
pub extern "C" fn init_slot(slot: i32, frame_size: i32, hop: i32, max_bin: i32) -> i32 {
    let Some(base) = slot_base(slot) else {
        return -1;
    };
    let Some(frame_size) = valid_frame_size(frame_size) else {
        return -1;
    };
    if hop <= 0 {
        return -1;
    }
    let hop = hop as usize;
    let m = frame_size >> 1;
    if max_bin < 1 || max_bin as usize >= m {
        return -1;
    }
    let max_bin = max_bin as usize;
    let params = offset_ptr::<i32>(base, OFF_PARAMS);
    let scale = unsafe { *(offset_ptr::<f32>(base, OFF_PARAMS + PARAM_SCALE * 4) as *const f32) };
    if !scale.is_finite() || scale <= 0.0 {
        return -1;
    }
    let chunk_frames = chunk_frames_for(frame_size, hop);
    if chunk_frames < 4 {
        return -1;
    }
    let levels = m.trailing_zeros();
    unsafe {
        *params.add(PARAM_FRAME_SIZE) = frame_size as i32;
        *params.add(PARAM_HOP) = hop as i32;
        *params.add(PARAM_MAX_BIN) = max_bin as i32;
        *params.add(PARAM_M) = m as i32;
        *params.add(PARAM_CHUNK_FRAMES) = chunk_frames as i32;
    }
    let rev = offset_ptr::<u16>(base, OFF_REV);
    let mut index = 0;
    while index < m {
        let mut x = index;
        let mut reversed = 0;
        let mut bit = 0;
        while bit < levels {
            reversed = (reversed << 1) | (x & 1);
            x >>= 1;
            bit += 1;
        }
        unsafe { *rev.add(index) = reversed as u16; }
        index += 1;
    }
    let prev = offset_ptr::<f32>(base, OFF_PREV);
    let mut bin = 0;
    while bin <= max_bin {
        unsafe { *prev.add(bin) = 0.0; }
        bin += 1;
    }
    unsafe { *params.add(PARAM_READY) = READY_MAGIC; }
    chunk_frames as i32
}

struct Plan {
    frame_size: usize,
    hop: usize,
    max_bin: usize,
    m: usize,
    inbuf: *const f32,
    out_flux: *mut f32,
    out_level: *mut f32,
    window: *const f32,
    cos_t: *const f32,
    sin_t: *const f32,
    weights: *const f32,
    prev: *mut f32,
    rev: *const u16,
    zr: *mut f32,
    zi: *mut f32,
}

#[inline(always)]
fn fast_log_f32x4(y: v128) -> v128 {
    let exp_u = u32x4_shr(y, 23);
    let exp_i = i32x4_sub(exp_u, i32x4_splat(127));
    let e = f32x4_convert_i32x4(exp_i);
    let m = v128_or(
        v128_and(y, i32x4_splat(0x007f_ffff)),
        i32x4_splat(0x3f80_0000),
    );
    let u = f32x4_sub(m, f32x4_splat(1.0));
    let u2 = f32x4_mul(u, u);
    let u4 = f32x4_mul(u2, u2);
    let u6 = f32x4_mul(u4, u2);
    let q0 = f32x4_add(f32x4_splat(0.999_967_08), f32x4_mul(f32x4_splat(-0.499_285_05), u));
    let q1 = f32x4_add(f32x4_splat(0.327_225_72), f32x4_mul(f32x4_splat(-0.223_165_86), u));
    let q2 = f32x4_add(f32x4_splat(0.130_833_43), f32x4_mul(f32x4_splat(-0.052_437_537), u));
    let mut inner = f32x4_add(q0, f32x4_mul(u2, q1));
    inner = f32x4_add(inner, f32x4_mul(u4, q2));
    inner = f32x4_add(inner, f32x4_mul(u6, f32x4_splat(0.010_009_29)));
    let p = f32x4_mul(inner, u);
    f32x4_add(f32x4_mul(e, f32x4_splat(0.693_147_2)), p)
}

#[inline(always)]
fn transpose4(a: v128, b: v128, c: v128, d: v128) -> (v128, v128, v128, v128) {
    let t0 = i8x16_shuffle::<0, 1, 2, 3, 16, 17, 18, 19, 4, 5, 6, 7, 20, 21, 22, 23>(a, b);
    let t1 = i8x16_shuffle::<8, 9, 10, 11, 24, 25, 26, 27, 12, 13, 14, 15, 28, 29, 30, 31>(a, b);
    let t2 = i8x16_shuffle::<0, 1, 2, 3, 16, 17, 18, 19, 4, 5, 6, 7, 20, 21, 22, 23>(c, d);
    let t3 = i8x16_shuffle::<8, 9, 10, 11, 24, 25, 26, 27, 12, 13, 14, 15, 28, 29, 30, 31>(c, d);
    let o0 = i8x16_shuffle::<0, 1, 2, 3, 4, 5, 6, 7, 16, 17, 18, 19, 20, 21, 22, 23>(t0, t2);
    let o1 = i8x16_shuffle::<8, 9, 10, 11, 12, 13, 14, 15, 24, 25, 26, 27, 28, 29, 30, 31>(t0, t2);
    let o2 = i8x16_shuffle::<0, 1, 2, 3, 4, 5, 6, 7, 16, 17, 18, 19, 20, 21, 22, 23>(t1, t3);
    let o3 = i8x16_shuffle::<8, 9, 10, 11, 12, 13, 14, 15, 24, 25, 26, 27, 28, 29, 30, 31>(t1, t3);
    (o0, o1, o2, o3)
}

#[inline(always)]
unsafe fn window_pair(
    inbuf: *const f32,
    off: usize,
    k: usize,
    we: v128,
    wo: v128,
) -> (v128, v128, v128) {
    let p = inbuf.add(off + 2 * k) as *const v128;
    let a = v128_load(p);
    let b = v128_load(p.add(1));
    let even = i8x16_shuffle::<0, 1, 2, 3, 8, 9, 10, 11, 16, 17, 18, 19, 24, 25, 26, 27>(a, b);
    let odd = i8x16_shuffle::<4, 5, 6, 7, 12, 13, 14, 15, 20, 21, 22, 23, 28, 29, 30, 31>(a, b);
    let raw = f32x4_add(f32x4_mul(even, even), f32x4_mul(odd, odd));
    (f32x4_mul(even, we), f32x4_mul(odd, wo), raw)
}

#[inline(always)]
fn horizontal_sum(v: v128) -> f32 {
    f32x4_extract_lane::<0>(v)
        + f32x4_extract_lane::<1>(v)
        + f32x4_extract_lane::<2>(v)
        + f32x4_extract_lane::<3>(v)
}

#[inline(always)]
unsafe fn fill_group(plan: &Plan, j0: usize) {
    let m = plan.m;
    let off0 = j0 * plan.hop;
    let off1 = (j0 + 1) * plan.hop;
    let off2 = (j0 + 2) * plan.hop;
    let off3 = (j0 + 3) * plan.hop;
    let even_window = plan.window;
    let odd_window = plan.window.add(m);
    let mut raw0 = f32x4_splat(0.0);
    let mut raw1 = f32x4_splat(0.0);
    let mut raw2 = f32x4_splat(0.0);
    let mut raw3 = f32x4_splat(0.0);
    let mut k = 0;
    while k < m {
        let we = v128_load(even_window.add(k) as *const v128);
        let wo = v128_load(odd_window.add(k) as *const v128);
        let (e0, o0, r0) = window_pair(plan.inbuf, off0, k, we, wo);
        let (e1, o1, r1) = window_pair(plan.inbuf, off1, k, we, wo);
        let (e2, o2, r2) = window_pair(plan.inbuf, off2, k, we, wo);
        let (e3, o3, r3) = window_pair(plan.inbuf, off3, k, we, wo);
        raw0 = f32x4_add(raw0, r0);
        raw1 = f32x4_add(raw1, r1);
        raw2 = f32x4_add(raw2, r2);
        raw3 = f32x4_add(raw3, r3);
        let (r0, r1, r2, r3) = transpose4(e0, e1, e2, e3);
        let dst_r = plan.zr.add(k * 4);
        v128_store(dst_r as *mut v128, r0);
        v128_store(dst_r.add(4) as *mut v128, r1);
        v128_store(dst_r.add(8) as *mut v128, r2);
        v128_store(dst_r.add(12) as *mut v128, r3);
        let (i0, i1, i2, i3) = transpose4(o0, o1, o2, o3);
        let dst_i = plan.zi.add(k * 4);
        v128_store(dst_i as *mut v128, i0);
        v128_store(dst_i.add(4) as *mut v128, i1);
        v128_store(dst_i.add(8) as *mut v128, i2);
        v128_store(dst_i.add(12) as *mut v128, i3);
        k += 4;
    }
    let inv_n = 1.0 / plan.frame_size as f32;
    let sums = [
        horizontal_sum(raw0),
        horizontal_sum(raw1),
        horizontal_sum(raw2),
        horizontal_sum(raw3),
    ];
    let mut lane = 0;
    while lane < 4 {
        let value = f32x4_extract_lane::<0>(f32x4_sqrt(f32x4_splat(sums[lane] * inv_n)));
        *plan.out_level.add(j0 + lane) = value;
        lane += 1;
    }
}

#[inline(always)]
unsafe fn bit_reverse(plan: &Plan) {
    let m = plan.m;
    let mut k = 0;
    while k < m {
        let j = *plan.rev.add(k) as usize;
        if j > k {
            let a = plan.zr.add(k * 4) as *mut v128;
            let b = plan.zr.add(j * 4) as *mut v128;
            let ta = v128_load(a);
            let tb = v128_load(b);
            v128_store(a, tb);
            v128_store(b, ta);
            let c = plan.zi.add(k * 4) as *mut v128;
            let d = plan.zi.add(j * 4) as *mut v128;
            let tc = v128_load(c);
            let td = v128_load(d);
            v128_store(c, td);
            v128_store(d, tc);
        }
        k += 1;
    }
}

#[inline(always)]
unsafe fn butterfly_pair(plan: &Plan, l: usize, r: usize, c: v128, s: v128) {
    let zr = plan.zr;
    let zi = plan.zi;
    let vr = v128_load(zr.add(r) as *const v128);
    let vi = v128_load(zi.add(r) as *const v128);
    let vl = v128_load(zr.add(l) as *const v128);
    let vli = v128_load(zi.add(l) as *const v128);
    let tr = f32x4_sub(f32x4_mul(vr, c), f32x4_mul(vi, s));
    let ti = f32x4_add(f32x4_mul(vr, s), f32x4_mul(vi, c));
    v128_store(zr.add(r) as *mut v128, f32x4_sub(vl, tr));
    v128_store(zi.add(r) as *mut v128, f32x4_sub(vli, ti));
    v128_store(zr.add(l) as *mut v128, f32x4_add(vl, tr));
    v128_store(zi.add(l) as *mut v128, f32x4_add(vli, ti));
}

#[inline(always)]
unsafe fn fft_group(plan: &Plan) {
    let m = plan.m;
    let mut base = 0;
    while base < m {
        let l = base * 4;
        let r = (base + 1) * 4;
        let vr = v128_load(plan.zr.add(r) as *const v128);
        let vi = v128_load(plan.zi.add(r) as *const v128);
        let vl = v128_load(plan.zr.add(l) as *const v128);
        let vli = v128_load(plan.zi.add(l) as *const v128);
        v128_store(plan.zr.add(r) as *mut v128, f32x4_sub(vl, vr));
        v128_store(plan.zi.add(r) as *mut v128, f32x4_sub(vli, vi));
        v128_store(plan.zr.add(l) as *mut v128, f32x4_add(vl, vr));
        v128_store(plan.zi.add(l) as *mut v128, f32x4_add(vli, vi));
        base += 2;
    }
    let mut len = 4;
    while len <= m {
        let half_len = len >> 1;
        let step = m / len;
        let mut off = 0;
        while off < half_len {
            let idx = off * step * 2;
            let c = f32x4_splat(*plan.cos_t.add(idx));
            let s = f32x4_splat(*plan.sin_t.add(idx));
            let mut base = 0;
            while base < m {
                let l = (base + off) * 4;
                let r = (base + off + half_len) * 4;
                butterfly_pair(plan, l, r, c, s);
                base += len;
            }
            off += 1;
        }
        len <<= 1;
    }
}

#[inline(always)]
unsafe fn flux_bin(plan: &Plan, bin: usize, scale_v: v128) -> v128 {
    let half = f32x4_splat(0.5);
    let zero = f32x4_splat(0.0);
    let one = f32x4_splat(1.0);
    let k4 = bin * 4;
    let mk4 = (plan.m - bin) * 4;
    let ar = v128_load(plan.zr.add(k4) as *const v128);
    let ai = v128_load(plan.zi.add(k4) as *const v128);
    let br = v128_load(plan.zr.add(mk4) as *const v128);
    let bi = v128_load(plan.zi.add(mk4) as *const v128);
    let er = f32x4_mul(f32x4_add(ar, br), half);
    let ei = f32x4_mul(f32x4_sub(ai, bi), half);
    let dr = f32x4_sub(ar, br);
    let di = f32x4_add(ai, bi);
    let ov = f32x4_mul(di, half);
    let oi = f32x4_mul(dr, f32x4_splat(-0.5));
    let wr = f32x4_splat(*plan.cos_t.add(bin));
    let wi = f32x4_splat(*plan.sin_t.add(bin));
    let xr = f32x4_add(er, f32x4_sub(f32x4_mul(wr, ov), f32x4_mul(wi, oi)));
    let xi = f32x4_add(ei, f32x4_add(f32x4_mul(wr, oi), f32x4_mul(wi, ov)));
    let mag = f32x4_sqrt(f32x4_add(f32x4_mul(xr, xr), f32x4_mul(xi, xi)));
    let y = f32x4_add(one, f32x4_mul(mag, scale_v));
    let lm = fast_log_f32x4(y);
    let p = f32x4_splat(*plan.prev.add(bin));
    let pv = i8x16_shuffle::<16, 17, 18, 19, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11>(lm, p);
    let diff = f32x4_max(f32x4_sub(lm, pv), zero);
    let w = f32x4_splat(*plan.weights.add(bin));
    *plan.prev.add(bin) = f32x4_extract_lane::<3>(lm);
    f32x4_mul(diff, w)
}

#[inline(always)]
unsafe fn flux_group(plan: &Plan, j0: usize, scale: f32) {
    let zero = f32x4_splat(0.0);
    let scale_v = f32x4_splat(scale);
    let max_bin = plan.max_bin;
    let mut acc0 = zero;
    let mut acc1 = zero;
    let mut bin = 1;
    while bin + 1 <= max_bin {
        acc0 = f32x4_add(acc0, flux_bin(plan, bin, scale_v));
        acc1 = f32x4_add(acc1, flux_bin(plan, bin + 1, scale_v));
        bin += 2;
    }
    if bin <= max_bin {
        acc0 = f32x4_add(acc0, flux_bin(plan, bin, scale_v));
    }
    let acc = f32x4_add(acc0, acc1);
    *plan.out_flux.add(j0) = f32x4_extract_lane::<0>(acc);
    *plan.out_flux.add(j0 + 1) = f32x4_extract_lane::<1>(acc);
    *plan.out_flux.add(j0 + 2) = f32x4_extract_lane::<2>(acc);
    *plan.out_flux.add(j0 + 3) = f32x4_extract_lane::<3>(acc);
}

fn params_valid(
    frame_size: usize,
    hop: usize,
    max_bin: usize,
    m: usize,
    chunk_frames: usize,
    scale: f32,
) -> bool {
    if valid_frame_size(frame_size as i32) != Some(frame_size) {
        return false;
    }
    if hop == 0 || max_bin < 1 || max_bin >= m || m != frame_size >> 1 {
        return false;
    }
    if chunk_frames < 4 || chunk_frames > CHUNK_FRAME_CAP || chunk_frames % 4 != 0 {
        return false;
    }
    if !scale.is_finite() || scale <= 0.0 {
        return false;
    }
    match (chunk_frames - 1)
        .checked_mul(hop)
        .and_then(|value| value.checked_add(frame_size))
    {
        Some(needed) => needed <= INPUT_CAP,
        None => false,
    }
}

#[no_mangle]
pub extern "C" fn process_chunk(slot: i32) -> i32 {
    let Some(base) = slot_base(slot) else {
        return -1;
    };
    let params = offset_ptr::<i32>(base, OFF_PARAMS);
    if unsafe { *params.add(PARAM_READY) } != READY_MAGIC {
        return -1;
    }
    let frame_size = unsafe { *params.add(PARAM_FRAME_SIZE) } as usize;
    let hop = unsafe { *params.add(PARAM_HOP) } as usize;
    let max_bin = unsafe { *params.add(PARAM_MAX_BIN) } as usize;
    let m = unsafe { *params.add(PARAM_M) } as usize;
    let chunk_frames = unsafe { *params.add(PARAM_CHUNK_FRAMES) } as usize;
    let scale = unsafe { *(params.add(PARAM_SCALE) as *const f32) };
    if !params_valid(frame_size, hop, max_bin, m, chunk_frames, scale) {
        return -1;
    }
    debug_assert!(frame_size >= MIN_FRAME && frame_size <= MAX_FRAME && frame_size.is_power_of_two());
    debug_assert!(hop > 0);
    debug_assert!(max_bin >= 1 && max_bin < m);
    debug_assert_eq!(m, frame_size >> 1);
    debug_assert!(chunk_frames >= 4 && chunk_frames <= CHUNK_FRAME_CAP && chunk_frames % 4 == 0);
    debug_assert!((chunk_frames - 1) * hop + frame_size <= INPUT_CAP);
    let plan = Plan {
        frame_size,
        hop,
        max_bin,
        m,
        inbuf: offset_ptr::<f32>(base, OFF_INPUT) as *const f32,
        out_flux: offset_ptr::<f32>(base, OFF_FLUX),
        out_level: offset_ptr::<f32>(base, OFF_LEVEL),
        window: offset_ptr::<f32>(base, OFF_WINDOW) as *const f32,
        cos_t: offset_ptr::<f32>(base, OFF_COS) as *const f32,
        sin_t: offset_ptr::<f32>(base, OFF_SIN) as *const f32,
        weights: offset_ptr::<f32>(base, OFF_WEIGHTS) as *const f32,
        prev: offset_ptr::<f32>(base, OFF_PREV),
        rev: offset_ptr::<u16>(base, OFF_REV) as *const u16,
        zr: offset_ptr::<f32>(base, OFF_ZR),
        zi: offset_ptr::<f32>(base, OFF_ZI),
    };
    let mut j0 = 0;
    while j0 < chunk_frames {
        unsafe {
            fill_group(&plan, j0);
            bit_reverse(&plan);
            fft_group(&plan);
            flux_group(&plan, j0, scale);
        }
        j0 += 4;
    }
    0
}
