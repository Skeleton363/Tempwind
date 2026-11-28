# Instruction scope (Phase 1, extended in Phase 2)

Status: **rule decided (Phase 1 plan); census numbers from M1.** Phase 1's done-when says "all instruction fixtures pass". This note says which instructions that covers, and how CI enforces it.

## Targets

The scope comes from the real programs Phase 1 must run, built with MinGW-w64 (GCC 13.2, `msvcrt.dll` CRT, win32 threads) by `.github/workflows/targets.yml`:

- `7zz.exe`: 7-Zip's standalone console (Alone2 bundle), the Phase 1 7-Zip CLI;
- `coremark.exe`: CoreMark with our Win64 port;
- the L2 test programs in `tests/native/` (MinGW CRT startup included).

**Phase 2 (M1) adds Wine's DLL closure** (`docs/design/wine-build.md`, "The DLL closure"). That is every PE module of the pinned Wine 11 build that a Phase 2 run may load, together with `kernel32_test.exe` and `ntdll_test.exe`.
- **The same rule applies:** every form in the closure's census within the CPUID profile has recorded fixtures, replay is 100 %, and `census --check` gates it in CI.
- **Exclusions:**
  - Code outside the profile, such as a CPUID-gated AVX path in `ucrtbase.dll`, is listed by function name under "Outside the CPUID profile". It stays out of scope, since our `cpuid` never selects it.
  - Instructions that only privileged or fault-testing code runs, such as `hlt`, `cli`, `in`/`out` and `int 2d` in the ntdll exception tests, are excluded by name with their reason. At run time they stop loudly, or from M5 they raise the exception the CPU would.
- **The census grows with the closure.** The Phase 1 numbers below stay as they were, and the Wine closure's census gets its own section when M1 records it.

## CPUID profile

What translated code reports through `cpuid` in Phase 1:

| Advertised | Not advertised |
|---|---|
| x86-64 baseline: x87 (FPU), MMX, SSE, SSE2, CMOV, CX8, FXSR, SYSCALL bit as on any x86-64 CPU, plus CMPXCHG16B and LAHF/SAHF in 64-bit mode | SSE3, SSSE3, SSE4.1, SSE4.2, POPCNT, AVX, AVX2, AVX-512, FMA, F16C, BMI1/2, LZCNT, MOVBE, AES-NI, PCLMULQDQ, SHA, RDRAND/RDSEED, XSAVE/OSXSAVE |

- `pause` and the multi-byte `nop` (`0F 1F`) have no CPUID bit and run on every x86-64 CPU; they count as baseline.
- Programs that dispatch on CPUID (7-Zip's AES, SHA, CRC and match-finder paths, for example) take their generic paths.
- Their results don't depend on the path taken, so the output still matches a native run on a CPU with every feature.
- Without BMI1 and LZCNT, `F3 0F BC` and `F3 0F BD` execute as `bsf` and `bsr`, not as `tzcnt` and `lzcnt`. The translator and the census decode them that way (`x64wasm::DECODER_OPTIONS`, iced's `NO_MPFX_0FBC | NO_MPFX_0FBD`). MinGW's gdtoa (`__trailz_D2A`, `__d2b_D2A`) relies on this encoding. The oracle records on a CPU that has both features, so fixtures for these forms use the plain `0F BC`/`0F BD` encodings.
- Raising the profile later only adds forms to the scope.

### `cpuid` results (M4)

`cpuid` (`0F A2`) is lowered from M4; it moved from M5, because MinGW's `fesetround`, `feclearexcept` and `fetestexcept` call `__mingw_has_sse`, which executes it. It reads EAX (the leaf) and ignores ECX (the subleaf). It writes EAX, EBX, ECX and EDX as 32-bit registers, zero-extending them into RAX, RBX, RCX and RDX, and changes no flags. The values describe the profile above and nothing more:

| Leaf (EAX) | EAX | EBX | ECX | EDX |
|---|---|---|---|---|
| `0` | `0x1` (highest basic leaf) | `0x706D6554` "Temp" | `0x55504356` "VCPU" | `0x646E6977` "wind" |
| `1` | `0x600` (family 6, model 0, stepping 0) | `0` | `0x2000` (CMPXCHG16B) | `0x07808101` (FPU, CX8, CMOV, MMX, FXSR, SSE, SSE2) |
| `0x80000000` | `0x80000004` (highest extended leaf) | `0` | `0` | `0` |
| `0x80000001` | `0` | `0` | `0x1` (LAHF/SAHF) | `0x20100800` (SYSCALL, NX, LM) |
| `0x80000002`-`0x80000004` | brand string | | | |
| any other | `0` | `0` | `0` | `0` |

- The vendor string (EBX, EDX, ECX) is "TempwindVCPU": a vendor of our own, so programs don't apply workarounds for a real CPU model. Software that knows neither vendor takes its generic paths.
- The brand string is "Tempwind virtual x86-64 CPU" padded with NUL bytes to 48. Leaf `0x80000002` holds bytes 0-15, `…03` bytes 16-31 and `…04` bytes 32-47, each in EAX, EBX, ECX, EDX order (little-endian).
- Leaf 1 advertises no TSC, CLFSH or HTT, so EBX (CLFLUSH size, logical processor count, APIC ID) is 0. `rdtsc` and `clflush` stay unlowered.
- Leaves above the highest one return zeros (as on AMD; Intel would repeat the highest basic leaf). Programs that check the highest leaf first, as they should, never see them.
- The dedicated test (`crates/x64wasm/tests`) translates `cpuid` and checks every row, including leaves 2, 7 and `0x80000005` (zeros), and that RFLAGS and the other registers are unchanged. `cpuid` stays out of the L1 fixtures: a real CPU answers differently.

## M4 additions to the scope

The rule above decides which forms need fixtures. M4 adds forms by decision as well, as M3 did with the SSE/SSE2 integer forms (`docs/status/phase-1.md`, "Decisions taken in M4"):

- **Every SSE/SSE2 floating-point form** with XMM, GPR or memory operands:
  - `add`, `sub`, `mul`, `div`, `min`, `max` and `sqrt` in `ps`, `ss`, `pd` and `sd`;
  - `cmpps`, `cmpss`, `cmppd` and `cmpsd` (all eight predicates), and `comiss`, `ucomiss`, `comisd` and `ucomisd`;
  - the conversions `cvtsi2ss`, `cvtsi2sd`, `cvtss2si`, `cvttss2si`, `cvtsd2si`, `cvttsd2si` (32- and 64-bit GPRs), `cvtss2sd`, `cvtsd2ss`, `cvtps2pd`, `cvtpd2ps`, `cvtdq2ps`, `cvtps2dq`, `cvttps2dq`, `cvtdq2pd`, `cvtpd2dq` and `cvttpd2dq`.
  - **Excluded:**
    - `rcpps`, `rcpss`, `rsqrtps` and `rsqrtss`: their results are approximations that differ between Intel and AMD, so their fixtures couldn't be CPU-independent;
    - the conversions with MMX operands (`cvtpi2ps`, `cvtps2pi`, `cvttps2pi`, `cvtpi2pd`, `cvtpd2pi`, `cvttpd2pi`), which no target uses.

  Phase 2's Wine DLLs and later programs use the whole set, and once the exact soft float and the generators exist, each form costs little.
- **x87:** the forms of the census, which includes the float L2 program (`tests/native/l2_float.c`, its `long double` code and MinGW's fenv and rounding functions), plus the control forms those functions use: `fnstcw`, `fldcw`, `fnstsw` (m16 and AX), `fnstenv`, `fldenv`, `fnclex` and `fwait`. All share one exact 80-bit core, so more x87 forms are cheap to add when a census needs them. The list, as iced `Code`s:
  - **loads and stores:** `Fld_m64fp`, `Fld_m80fp`, `Fld_sti`, `Fild_m32int`, `Fild_m64int`, `Fldz`, `Fstp_m32fp`, `Fstp_m64fp`, `Fstp_m80fp`, `Fstp_sti`, `Fistp_m16int`, `Fistp_m32int`, `Fistp_m64int`, `Fxch_st0_sti`;
  - **arithmetic:** `Fadd_m32fp`, `Fadd_st0_sti`, `Faddp_sti_st0`, `Fsubp_sti_st0`, `Fmul_m64fp`, `Fmul_sti_st0`, `Fmulp_sti_st0`, `Fdiv_st0_sti`, `Fdiv_sti_st0`, `Fdivp_sti_st0`, `Fdivr_st0_sti`, `Fdivrp_sti_st0`, `Fsqrt`, `Frndint`, `Fscale`, `Fabs`, `Fchs`;
  - **compares:** `Fcomp_m64fp`, `Ficomp_m16int`, `Fcomi_st0_sti`, `Fucomi_st0_sti`, `Fucomip_st0_sti`;
  - **control:** `Fninit` (M3), `Fnstcw_m2byte`, `Fldcw_m2byte`, `Fnstsw_m2byte`, `Fnstsw_AX`, `Fnstenv_m28byte`, `Fldenv_m28byte`, `Fnclex`, `Wait`.
  - **Excluded:** the transcendental instructions (`fsin`, `fcos`, `fsincos`, `fptan`, `fpatan`, `f2xm1`, `fyl2x`, `fyl2xp1`). Their results depend on the CPU model, so fixtures couldn't be CPU-independent. If a program needs them, they get their own tests.
- **`cpuid`**, with the dedicated test above.

## The rule: "all instruction fixtures pass"

1. **Scope S** is every iced-x86 `Code` (one encoding form, for example `Add_rm64_imm8`) that appears in the census of the pinned targets and whose `cpuid_features()` are all in the profile, minus these exclusions:
   - privileged or system instructions that never run in user mode (`hlt`, `in`/`out`, `cli`/`sti`, control and debug register moves, …);
   - `syscall`/`sysenter` (PE user code doesn't use them in Phase 1);
   - nondeterministic instructions (`cpuid`, `rdtsc`, `rdtscp`, `rdrand`, `rdseed`), which get dedicated tests instead of recorded fixtures (`cpuid` must return the profile above).
   - debug traps: `int1` (ICEBP, `F1`), which raises #DB for a debugger. Decided at the M5 gate: it occurs in the targets only in gaps (data the sweep reads as code). The other gap-only forms stay in scope; they all have fixtures.
   - Phase 2 (M1): `int3` (#BP) joins the debug traps, and `int imm8` the privileged or system instructions (user mode may only use vector 3; Windows code uses 29h for `__fastfail` and 2Dh for the debug services). Neither can be recorded: the recorder treats a `SIGTRAP` other than its single step, and a #GP it didn't predict, as errors.
   - Phase 2 (M5): `int3` is lowered, as a breakpoint fault (`EXIT_FAULT` with `FAULT_BREAKPOINT`; `translator.md`, "Faults"), and Wine's dispatcher raises it. It stays outside S, with no fixtures: a translator test and `l2_seh.exe` cover it. `int imm8` stays `EXIT_UNSUPPORTED`.
   - vendor-dependent forms: `movsxd` without REX.W (`Movsxd_r16_rm16`, `Movsxd_r32_rm32`). The SDM discourages it and the oracle's generator has excluded it since M3; it occurs only in data (Wine closure census, below).
2. **Fixtures.** Every Code in S has recorded L1 fixtures in `crates/testkit/fixtures/l1/`:
   - covering each operand-kind combination (register or memory, every width the Code allows);
   - for memory operands, all 9 address modes of the oracle (base, base+disp8, base+disp32, base+index, base+index+disp8, base+index+disp32, index+disp32, absolute, RIP-relative);
   - at least 32 cases each, edge values first;
   - with `flags_mask` excluding the flags the SDM leaves undefined (iced's `rflags_undefined()` as a cross-check).
3. **Replay.** `testkit replay` passes 100 % with 0 unsupported, and `testkit record --check` reproduces every fixture on GitHub's runner.
4. **Enforcement.** `testkit census --check` runs in CI on the pinned targets. It fails if any Code in S has no fixtures, so the rule holds automatically whenever the targets change.

**Fixtures first.** An instruction PR's first commit adds the generator and the recorded fixtures; the translation comes after, and replay shows the progress.

## Census

Measured on the binaries of the `targets-4b411bf` build of 2026-10-23, with the profile's decoding of `F3 0F BC`/`F3 0F BD` (above). `tests/targets/targets.lock` names the current release; its `census.md` and `census.json` assets have the full tables. `testkit census` produces them from the `.pdata` function ranges of each executable, plus a linear sweep of the gaps in executable sections (import thunks, `___chkstk_ms`; `int3`, `nop` and zero padding is counted apart). The builds are bit-for-bit reproducible: `targets-0c3a264` has the same `7zz.exe` and `coremark.exe` hashes.

| | 7zz.exe | coremark.exe | hello.exe (L2) | combined |
|---|---|---|---|---|
| file size (bytes) | 4,032,180 | 265,161 | 251,488 | |
| functions (`.pdata`) | 6,289 | 134 | 95 | 6,518 |
| instructions in functions | 520,823 | 9,668 | 7,482 | 537,973 |
| instructions in gaps | 748 | 64 | 64 | 876 |
| padding instructions (not counted) | 23,317 | 536 | 435 | 24,288 |
| undecodable bytes in functions / gaps | 0 / 85 | 0 / 14 | 0 / 15 | 0 / 114 |
| distinct `Code`s | 436 | 220 | 197 | 443 |

Sources: 7-Zip 25.01 (`7z2501-src.tar.xz`, sha256 `ed087f83...c36e`), CoreMark commit `1f483d5` (tarball sha256 `4067e7f2...f987`), MinGW-w64 GCC 13.2.0 (win32 threads, `msvcrt.dll` CRT), `-O2`, no assembler, symbols kept. All function ranges decode: no invalid byte inside a `.pdata` range.

### Instructions per class

| class | 7zz.exe | coremark.exe | hello.exe | combined | share | distinct `Code`s |
|---|---|---|---|---|---|---|
| integer | 507,910 | 9,533 | 7,368 | 524,811 | 97.4% | 310 |
| SSE2 | 8,320 | 162 | 145 | 8,627 | 1.6% | 61 |
| SSE | 4,388 | 16 | 12 | 4,416 | 0.8% | 7 |
| x87 | 32 | 21 | 21 | 74 | 0.0% | 9 |
| AVX and later (VEX, BMI, ...) | 638 | 0 | 0 | 638 | 0.1% | 31 |
| SSE3 to SSE4.2, POPCNT | 56 | 0 | 0 | 56 | 0.0% | 4 |
| AES, PCLMULQDQ, SHA | 212 | 0 | 0 | 212 | 0.0% | 19 |
| other (`cpuid`, `xgetbv`) | 15 | 0 | 0 | 15 | 0.0% | 2 |

MMX has no instructions in these builds. `mov` alone is 34.5 % of all instructions; the top 15 mnemonics (`mov`, `call`, `je`, `test`, `lea`, `cmp`, `add`, `jmp`, `pop`, `jne`, `nop`, `push`, `xor`, `sub`, `ret`) are 76 %. In all there are 214 distinct mnemonics.

### Outside the CPUID profile

| feature | instructions | mnemonics |
|---|---|---|
| AVX | 335 | `vaesdec`, `vaesenc`, `vmovd`, `vmovdqu`, `vmovq`, `vmovups`, `vpaddq`, `vpxor`, `vzeroupper`, ... |
| AVX2 | 311 | `vbroadcasti128`, `vextracti128`, `vinserti128`, `vpaddd`, `vpshufb`, `vpshufd`, `vperm2i128`, ... |
| SHA | 128 | `sha1msg1`, `sha1msg2`, `sha1nexte`, `sha1rnds4`, `sha256msg1`, `sha256msg2`, `sha256rnds2` |
| AES | 52 | `aesdec`, `aesdeclast`, `aesenc`, `aesenclast` and the `v` forms |
| SSSE3 | 44 | `palignr`, `pshufb` |
| VAES | 32 | `vaesdec`, `vaesdeclast`, `vaesenc`, `vaesenclast` |
| CPUID | 14 | `cpuid` (excluded from fixtures: dedicated tests) |
| SSE4.1 | 12 | `pinsrd`, `pmaxud` |
| XSAVE | 1 | `xgetbv` |

- **56 of the 443 `Code`s are outside the profile** (31 AVX and later, 19 crypto, 4 SSE3 and later, 2 other); all of them come from 7-Zip's hardware paths and the CPU feature probes. `coremark.exe` and `hello.exe` have none.
- **They are present in the image but not executed.** 27 of 7zz.exe's 6,289 functions contain such instructions: the `*_HW` AES and SHA routines (`AesCbc_Decode_HW_256`, `Sha256_UpdateBlocks_HW`, ...), the `Blake2sp_*_AVX2_Fast` and `*_V128_*` routines, `ShufBytes_*`, and the `CPU_IsSupported_*` probes with `z7_x86_cpuid`. With the profile, `cpuid` reports none of those features, so 7-Zip never calls them. Ahead-of-time translation of whole images (M2) has to translate such functions to a trap stub or leave them out; the census lists them by name (`out_of_profile_functions` in `census.json`).
- **`rep bsf` is not `tzcnt` here.** With iced-x86's default decoding, the first census counted 10 `tzcnt` (BMI1; 7 register and 3 memory forms of one `Code`):
  - where: MinGW's gdtoa (`__trailz_D2A`, `__d2b_D2A`, also in `coremark.exe` and `hello.exe`) and 7-Zip's LZX `x86_Filter4`;
  - what they are: the `F3 0F BC` encoding, which runs as `bsf` on a CPU without BMI1. The two differ when the source is zero;
  - now: the census decodes them as the profile executes them, and so does the translator. `F3 0F BD` (`lzcnt` or `bsr`) does not occur, but is decoded the same way.
- `xgetbv` appears once, in 7-Zip's probe; it is out of profile (XSAVE) and unreachable.

### Scope S from this census

- **491 in-scope forms** (a `Code` as register or memory variant) over 383 `Code`s.
- 5 `Code`s are excluded by the rule: `In_AL_imm8`, `Out_imm8_AL`, `Out_DX_AL`, `Hlt` (the first four only in gaps of 7zz.exe, so data bytes) and `Cpuid` (14 occurrences, dedicated test).
- 22 forms occur only in gaps, where the sweep reads some data bytes as code (`Std`, `Cmc`, `Int1`, `Loop_rel8_64_RCX`, ...). They are listed in `census.md` and count toward S as the rule is written. The M5 gate kept them, except `int1`, which the rule now excludes as a debug trap; the others have fixtures.
- **L1 fixtures cover 134 of the 491 forms (27.3 %)**, counting M2's `jmp` fixtures. `testkit census --check` lists the 357 missing ones, and fails until the instruction PRs add them (M5).
- **After M3:**
  - the M3 L2 programs (`tests/native/l2_*.c`) bring the scope to 509 forms;
  - L1 fixtures cover 484 of them: 67 families, 44,256 cases;
  - the 25 left are M4's SSE floating-point and x87 forms and the gap-only `int1`.
  - Of the 25, `fcomp m64`, `ficomp m16` and `fistp m16`/`m32` occur only in 7zz.exe's `.ctors` data, which the sweep reads as code; M4 records them anyway.

### Imports (the Win32 shim's surface)

| DLL | distinct functions | 7zz.exe | coremark.exe | hello.exe |
|---|---|---|---|---|
| `kernel32.dll` | 113 | 113 | 15 | 13 |
| `msvcrt.dll` | 54 | 51 | 34 | 35 |
| `advapi32.dll` | 14 | 14 | 0 | 0 |
| `oleaut32.dll` | 6 | 6 | 0 | 0 |
| `user32.dll` | 2 | 2 | 0 | 0 |

189 distinct functions in 5 DLLs (7zz.exe imports 186, coremark.exe 49, hello.exe 48). `ntdll`, `ws2_32`, `gdi32`, `shell32` and `ole32` are not imported. 7-Zip's `advapi32` use is registry and token privileges (`Reg*`, `AdjustTokenPrivileges`, `LookupPrivilegeValueW`, `OpenProcessToken`, `Get/SetFileSecurityW`, `SystemFunction036` = `RtlGenRandom`); `oleaut32` is the `BSTR`/`VARIANT` helpers; `user32` is `CharPrevExA` and `CharUpperW`. Names per DLL are in `census.md`.

## Wine closure census (Phase 2, M1)

Measured on release `wine-bf443f0`. Its PE modules are the same build as `wine-ccff087`'s and `wine-4c6ec0d`'s, the release `tests/targets/wine.lock` names; all three `closure.json` files list the same 83 modules, with the same bases and sizes, and the census of `wine-4c6ec0d` gives the same totals. The closure (`wine-build.md`, "The DLL closure") is 83 modules: 74 from `lib/wine/x86_64-windows` (`apisetschema.dll` is data only: no code, not translated), `kernel32_test.exe` and `ntdll_test.exe`, and the 7 Phase 1 roots. CI checks it with `testkit census --closure closure.json --tree <unpacked wine-pe-x86_64.tar.zst> <roots and test exes> --check`.

| | closure (83 modules) |
|---|---|
| file size (bytes) | 57,128,023 |
| functions (`.pdata`) | 69,267 |
| instructions in functions | 3,763,491 |
| instructions in gaps | 16,395 |
| padding instructions (not counted) | 617,078 |
| distinct `Code`s | 663 (59 outside the profile) |
| in-scope forms | 797 |

Per class: integer 3,695,557, SSE2 55,916, SSE 25,098, other 1,836 (`syscall`, `cpuid`, `rdtsc`), x87 572, AVX and later 639, crypto 212, SSE3 and later 56. Nearly all the AVX, crypto and SSE3+ instructions are 7-Zip's (Phase 1 census above).

### New forms (Phase 2, M1)
Wine's closure adds 16 forms to the 781 the Phase 1 families already covered. Each has its generator and recorded fixtures; the lowerings are in `translator.md`, "Wine closure forms":
- **in code:** `Pushfq/reg` and `Mov_r32m16_Sreg/mem` (ntdll's `RtlCaptureContext`, which stores RFLAGS and all six selectors), `Fxsave_m512byte/mem` (the same function), `Cmpxchg16b_m128/mem` (ntdll's SList functions), `Fprem/reg` (oleaut32's `VarR8Round`); `Popfq/reg` and `Mov_rm16_Sreg/reg` in `ntdll_test.exe` (`align_check_handler`, `test_exceptions`, `prot_fault_handler`);
- **only in data:** `Lahf/reg`, `Sahf/reg`, `Enterq_imm16_imm8/reg`, `Fadd_m64fp/mem`, `Fiadd_m32int/mem`, `Fsub_m32fp/mem`, `Fsubr_m64fp/mem`, `Fdivr_m32fp/mem`, `Fcomp_st0_sti/reg`. Wine's C++ runtime (msvcrt, ucrtbase, msvcp90, msvcr90) builds its RTTI tables with `__ASM_BLOCK_BEGIN`, which puts them in `.text` inside an `__asm_dummy_*` function that has a `.pdata` entry, so the census decodes them as function code. As with Phase 1's gap-only forms, they stay in scope and have fixtures.

### Exclusions in the closure
| `Code` | occurrences | where | reason |
|---|---|---|---|
| `Syscall` | 1,798 | the system call thunks of ntdll (258) and win32u (1,540) | syscall: Wine's PE side enters the Unix side here (M2's boundary) |
| `Int3` | 9 | ntdll (`DbgBreakPoint`, `DbgUserBreakPoint`, after the non-returning calls of `KiUser*Dispatcher`, `RtlUserThreadStart`); RTTI data in msvcp90, msvcr90 | debug trap (#BP) |
| `Int_imm8` | 1 | `int 29h` (`__fastfail`) in `ntdll_test.exe`'s `func_exception` | privileged or system |
| `Int1` | 4 | 7-Zip's gaps, RTTI data in msvcp90 | debug trap |
| `Cpuid` | 24 | probes: dbghelp's `write_minidump`, wineboot, `ntdll_test.exe`, MinGW's `__mingw_has_sse` (l2_float), 7-Zip | nondeterministic (dedicated test) |
| `Rdtsc`, `Rdtscp` | 8, 4 | wineboot's `read_tsc_frequency`, `ntdll_test.exe`'s `func_time` | nondeterministic |
| `Cli`, `Sti`, `Hlt`, `In_*`, `Out_*` | 4, 8, 2, 7, 10 | RTTI data in msvcrt, ucrtbase, msvcp90 and msvcr90; 7-Zip's gaps | privileged or system |
| `Movsxd_r32_rm32` | 1 | RTTI data in msvcr90 | vendor-dependent |

### Outside the CPUID profile
Besides 7-Zip's 27 functions and MinGW's `cpuid` probes (above), the Wine modules have 5 functions with out-of-profile instructions, all CPUID-gated or unreachable under the profile: `ntdll_test.exe`'s `test_extended_context` and `test_extended_context_handler` (AVX `vmovups ymm`, run only when `cpuid` reports AVX) and `func_time` (`rdtsc`), wineboot's `read_tsc_frequency` (`rdtsc`, `rdtscp`), and dbghelp's `write_minidump` (`cpuid`). No Wine DLL has an SSE3+ or AVX path in the closure: ucrtbase, msvcrt and ntdll use only baseline forms.

### Translation
Every closure module with code (82) translates with `translate-pe` and validates. The only unsupported sites are excluded or out-of-profile instructions: `syscall` (1,798), `cli`/`sti`/`in` in RTTI data (msvcp90 2, msvcr90 2), `rdtsc`/`rdtscp` (wineboot 8, `ntdll_test.exe` 4), `int 29h` and one AVX `vmovups` (`ntdll_test.exe`). Until Phase 2 M5, `int3` had 12 more (ntdll 8, kernelbase 4, after non-returning calls; the census table counts 9, since it decodes `.pdata` functions and gaps without padding, while discovery follows control flow, including the fall-through of calls that never return); from M5 they are breakpoint faults (`translator.md`, "Faults"), and the closure's unsupported sites went from 2,735 to 2,723. The 7 Phase 1 roots translate as before (Phase 1 measurements).

In V8 (Node 24.22, V8 13.6, this session's 4-CPU VM, median of 3; measured with `tests/bench/translator/images.mjs`, which M4 deleted with the shim), the 75 Wine modules with code (73 DLLs, drivers and programs, and the two test exes):

| | total | kernel32_test.exe | ntdll_test.exe | windowscodecs.dll | ucrtbase.dll | user32.dll |
|---|---:|---:|---:|---:|---:|---:|
| functions translated | 84,013 | 1,926 | 1,370 | | | |
| guest instructions translated | 3,101,519 | 441,752 | 313,435 | | | |
| wasm bytes | 153,469,164 | 23,396,424 | 16,544,643 | 8,733,747 | 6,985,799 | 6,250,846 |
| compile ms, default (lazy) | 258 | 35.7 | 21.9 | 14.3 | 11.2 | 9.0 |
| compile ms, eager Liftoff | 1,978 | 311.6 | 227.2 | 105.5 | 78.1 | 72.8 |
| compile ms, eager TurboFan | 57,063 | 10,042 | 6,824 | 2,642 | 2,206 | 2,312 |

`translate-pe` takes 11.2 s for all 75. The two test exes are a quarter of the bytes. The modules every Wine process loads are smaller: ntdll.dll 4.8 MB (52.7 ms eager Liftoff), kernelbase.dll 5.4 MB (66.8 ms), kernel32.dll 2.5 MB (26.7 ms).
