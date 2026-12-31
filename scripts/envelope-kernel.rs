#![no_std]

use core::arch::wasm32::*;
use core::panic::PanicInfo;
use core::ptr;

#[panic_handler]
fn panic(_info: &PanicInfo) -> ! {
    unreachable()
}

const SLOT_COUNT: usize = 4;
const INPUT_CAP: usize = 49152;
const FRAME_OUT_CAP: usize = 1024;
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

#[repr(C, align(16))]
struct SlotMem([u8; SLOT_STRIDE * SLOT_COUNT]);

static mut SLOT_MEM: SlotMem = SlotMem([0; SLOT_STRIDE * SLOT_COUNT]);
static mut SLOT_USED: u32 = 0;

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

unsafe fn slot_base(slot: i32) -> *mut u8 {
    (ptr::addr_of_mut!(SLOT_MEM) as *mut u8).add(slot as usize * SLOT_STRIDE)
}

unsafe fn at_f32(base: *mut u8, off: usize) -> *mut f32 {
    base.add(off) as *mut f32
}

#[no_mangle]
pub extern "C" fn alloc_slot() -> i32 {
    unsafe {
        let used = ptr::read(ptr::addr_of!(SLOT_USED));
        let mut index = 0;
        while index < SLOT_COUNT {
            let bit = 1u32 << index;
            if used & bit == 0 {
                ptr::write(ptr::addr_of_mut!(SLOT_USED), used | bit);
                return index as i32;
            }
            index += 1;
        }
        -1
    }
}

#[no_mangle]
pub extern "C" fn release_slot(slot: i32) {
    unsafe {
        let used = ptr::read(ptr::addr_of!(SLOT_USED));
        ptr::write(
            ptr::addr_of_mut!(SLOT_USED),
            used & !(1u32 << (slot as u32)),
        );
    }
}

#[no_mangle]
pub extern "C" fn input_ptr(slot: i32) -> *mut f32 {
    unsafe { at_f32(slot_base(slot), OFF_INPUT) }
}

#[no_mangle]
pub extern "C" fn flux_ptr(slot: i32) -> *mut f32 {
    unsafe { at_f32(slot_base(slot), OFF_FLUX) }
}

#[no_mangle]
pub extern "C" fn level_ptr(slot: i32) -> *mut f32 {
    unsafe { at_f32(slot_base(slot), OFF_LEVEL) }
}

#[no_mangle]
pub extern "C" fn window_ptr(slot: i32) -> *mut f32 {
    unsafe { at_f32(slot_base(slot), OFF_WINDOW) }
}

#[no_mangle]
pub extern "C" fn cos_ptr(slot: i32) -> *mut f32 {
    unsafe { at_f32(slot_base(slot), OFF_COS) }
}

#[no_mangle]
pub extern "C" fn sin_ptr(slot: i32) -> *mut f32 {
    unsafe { at_f32(slot_base(slot), OFF_SIN) }
}

#[no_mangle]
pub extern "C" fn weights_ptr(slot: i32) -> *mut f32 {
    unsafe { at_f32(slot_base(slot), OFF_WEIGHTS) }
}

#[no_mangle]
pub extern "C" fn input_capacity() -> i32 {
    INPUT_CAP as i32
}

#[no_mangle]
pub extern "C" fn scale_ptr(slot: i32) -> *mut f32 {
    unsafe { at_f32(slot_base(slot), OFF_PARAMS + 24) }
}

#[no_mangle]
pub extern "C" fn init_slot(slot: i32, frame_size: i32, hop: i32, max_bin: i32) {
    unsafe {
        let base = slot_base(slot);
        let params = at_f32(base, OFF_PARAMS) as *mut i32;
        let m = frame_size >> 1;
        let mut levels = 0;
        let mut size = m;
        while size > 1 {
            levels += 1;
            size >>= 1;
        }
        *params.add(0) = frame_size;
        *params.add(1) = hop;
        *params.add(2) = max_bin;
        *params.add(3) = m;
        *params.add(4) = levels;
        let rev = base.add(OFF_REV) as *mut u16;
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
            *rev.add(index as usize) = reversed as u16;
            index += 1;
        }
        let prev = at_f32(base, OFF_PREV);
        let mut bin = 0;
        while bin <= max_bin {
            *prev.add(bin as usize) = 0.0;
            bin += 1;
        }
    }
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
fn frame_offset(j0: usize, lane: usize, frame_count: usize, hop: usize) -> usize {
    let mut frame = j0 + lane;
    if frame >= frame_count {
        frame = frame_count - 1;
    }
    frame * hop
}

#[inline(always)]
fn horizontal_sum(v: v128) -> f32 {
    f32x4_extract_lane::<0>(v)
        + f32x4_extract_lane::<1>(v)
        + f32x4_extract_lane::<2>(v)
        + f32x4_extract_lane::<3>(v)
}

#[inline(always)]
unsafe fn fill_group(plan: &Plan, j0: usize, frame_count: usize) {
    let m = plan.m;
    let off0 = frame_offset(j0, 0, frame_count, plan.hop);
    let off1 = frame_offset(j0, 1, frame_count, plan.hop);
    let off2 = frame_offset(j0, 2, frame_count, plan.hop);
    let off3 = frame_offset(j0, 3, frame_count, plan.hop);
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

#[no_mangle]
pub extern "C" fn process_chunk(slot: i32, frame_count: i32) {
    unsafe {
        let base = slot_base(slot);
        let params = at_f32(base, OFF_PARAMS) as *const i32;
        let frame_size = *params.add(0) as usize;
        let plan = Plan {
            frame_size,
            hop: *params.add(1) as usize,
            max_bin: *params.add(2) as usize,
            m: *params.add(3) as usize,
            inbuf: at_f32(base, OFF_INPUT) as *const f32,
            out_flux: at_f32(base, OFF_FLUX),
            out_level: at_f32(base, OFF_LEVEL),
            window: at_f32(base, OFF_WINDOW) as *const f32,
            cos_t: at_f32(base, OFF_COS) as *const f32,
            sin_t: at_f32(base, OFF_SIN) as *const f32,
            weights: at_f32(base, OFF_WEIGHTS) as *const f32,
            prev: at_f32(base, OFF_PREV),
            rev: base.add(OFF_REV) as *const u16,
            zr: at_f32(base, OFF_ZR),
            zi: at_f32(base, OFF_ZI),
        };
        let count = frame_count as usize;
        let scale = *at_f32(base, OFF_PARAMS).add(6);
        let mut j0 = 0;
        while j0 < count {
            fill_group(&plan, j0, count);
            bit_reverse(&plan);
            fft_group(&plan);
            flux_group(&plan, j0, scale);
            j0 += 4;
        }
    }
}
