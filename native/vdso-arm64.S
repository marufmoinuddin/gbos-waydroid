//
// Copyright (C) 2017 The Android Open Source Project
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//      http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
//
// From AOSP, frameworks/libs/native_bridge_support/android_api/vdso/vdso_arm64.S. Changed for GBOS: the table
// native_bridge_jni_trampolines at the end was added. Everything above it is unmodified.
//
// Why: Google's ARM translator in the Googlebook image (libndk_translation.so) looks that table up by name as soon as
// an app loads an ARM library that has JNI_OnLoad, and aborts without it. The libnative_bridge_vdso.so in the same
// image does not have it, so every such app crashes. See docs/FIX-CATALOG.md.
//

.text
.globl native_bridge_trace
.type native_bridge_trace, #function
native_bridge_trace:
  ldr x3, =0
  blr x3

.text
.globl native_bridge_intercept_symbol
.type native_bridge_intercept_symbol, #function
native_bridge_intercept_symbol:
  ldr x3, =0
  blr x3

.text
.globl native_bridge_post_init
.type native_bridge_post_init, #function
native_bridge_post_init:
  ldr x3, =0
  blr x3

.text
// Symbol to set guest return address to when guest function is called from the runtime.
// Provides unwind info that corresponds to ScopedHostCallFrame.
// Provides 1 readable insn before and 2 after.
.text
  .cfi_startproc;
  .cfi_def_cfa w29, 32
  .cfi_offset w30, -24
  .cfi_offset w29, -32
  nop
.globl native_bridge_call_guest
.type native_bridge_call_guest, #function
native_bridge_call_guest:
  nop
  nop
  ldr x3, =0
  blr x3
  .cfi_endproc;

// One guest address per JNI function. The translator checks that there is room for 415 stubs of 8 bytes and puts a
// host trampoline on each stub, so the code here never runs.
.text
.balign 8
.globl native_bridge_jni_trampolines
.type native_bridge_jni_trampolines, #function
native_bridge_jni_trampolines:
.rept 415
  ldr x3, =0
  blr x3
.endr
.size native_bridge_jni_trampolines, . - native_bridge_jni_trampolines
