#!/usr/bin/env python3
# Second Waydroid hwcomposer SIGSEGV that reboots the desktop during compositing (webview/scroll/cursor).
# Sibling of patch-hwcomposer-nullbuf.py (which fixed get_buffer_metadata_cros). disable_hwc_overlays=1
# does NOT prevent this path, so it still fires intermittently (confirmed: tombstones repeatedly show it).
#
# Crash (tombstone): composer@2.1-service, SIGSEGV code 1 fault 0x5c (read), in
#   create_buffer_cros(display*, buffer_metadata const&, native_handle const*)+12  (hwcomposer.waydroid.so)
#   <- get_wl_buffer+386 <- apply_hwc_layer_to_window+33 <- handle_layer <- hwc_set
# The function is identical in both vendor builds we know apart from its address and where the call goes (0x38c20 in
# Lineage 23.2, 0x3e570 in Lineage 24.0). Disassembly, from 23.2:
#   38c20: 55               push %rbp
#   38c21: 48 89 e5         mov %rsp,%rbp
#   38c24: 53               push %rbx
#   38c25: 50               push %rax
#   38c26: 48 89 c8         mov %rcx,%rax          ; rcx = buffer-metadata ptr (null for a buffer-less layer)
#   38c29: 48 89 fb         mov %rdi,%rbx          ; rbx = first arg = return value
#   38c2c: 44 8b 41 5c      mov 0x5c(%rcx),%r8d    ; CRASH when rcx is NULL: reads [null+0x5c]
#   38c30: 8b 49 0c         mov 0xc(%rcx),%ecx
#   38c33: 44 8b 48 20      mov 0x20(%rax),%r9d
#   38c37: 44 8b 50 30      mov 0x30(%rax),%r10d
#   38c3b: 48 83 ec 08      sub $0x8,%rsp
#   38c3f: 50               push %rax
#   38c40: ff 70 64         push 0x64(%rax)
#   38c43: 41 52            push %r10
#   38c45: e8 86 50 03 00   call create_dmabuf_wl_buffer@plt (0x6dcd0)
#   38c4a: 48 83 c4 20      add $0x20,%rsp
#   38c4e: 48 89 d8         mov %rbx,%rax          ; <-- epilogue: return first arg
#   38c51: 48 83 c4 08      add $0x8,%rsp
#   38c55: 5b               pop %rbx
#   38c56: 5d               pop %rbp
#   38c57: c3               ret
#   38c58..38c5f: cc*8       (int3 padding)
#
# Fix: insert `test %rcx,%rcx ; je epilogue` right after the prologue. If the metadata ptr is null, skip
# the derefs + create_dmabuf_wl_buffer and jump to the existing epilogue (mov %rbx,%rax; add $8; pop;ret),
# which correctly unwinds the 3 pushes and returns the first arg (no buffer created -> caller skips the
# layer). Inserting the 5-byte check shifts the body +5, so the relative call is recomputed and the whole
# function + its int3 pad (64 bytes) is rewritten in place (new function is 61 bytes, 3 int3 to spare).
import sys

# (function address, address of create_dmabuf_wl_buffer@plt)
BUILDS = (
    (0x38c20, 0x6dcd0),      # Lineage 23.2 (Android 16)
    (0x3e570, 0x7fe60),      # Lineage 24.0 (Android 17)
)

PROLOGUE = bytes.fromhex("554889e553504889c84889fb")                         # 12
BODY = bytes.fromhex("448b415c8b490c448b4820448b50304883ec0850ff70644152")   # derefs + 3 arg pushes, 25
EPILOGUE = bytes.fromhex("4883c4204889d84883c4085b5dc3")                     # 14; the je lands on its mov %rbx,%rax
TEST_JE = bytes.fromhex("4885c97422")                                        # test %rcx,%rcx ; je epilogue
ZERO_SRET = bytes.fromhex("48890f")                                          # mov %rcx,(%rdi) -> *sret = 0 when rcx is NULL


def variant(fn, target, before_call, pad):
    """The 64 bytes of the function, with the relative call recomputed for where it ends up."""
    end_of_call = fn + len(before_call) + 5
    call = b"\xe8" + (target - end_of_call).to_bytes(4, "little", signed=True)
    out = before_call + call + EPILOGUE + b"\xcc" * pad
    assert len(out) == 64, len(out)
    return out


def main(path):
    with open(path, "rb") as f:
        b = bytearray(f.read())
    for fn, target in BUILDS:
        orig = variant(fn, target, PROLOGUE + BODY, 8)
        old_patch = variant(fn, target, PROLOGUE + TEST_JE + BODY, 3)      # an earlier version of this patch
        patch = variant(fn, target, PROLOGUE + ZERO_SRET + TEST_JE + BODY, 0)
        cur = bytes(b[fn:fn+64])
        if cur == patch:
            print("already patched (v2 sret-zero)"); return 0
        if cur in (orig, old_patch):
            b[fn:fn+64] = patch
            with open(path, "wb") as f:
                f.write(b)
            print(f"patched create_buffer_cros @ 0x{fn:x} (null-metadata check + sret zeroed)")
            return 0
    for fn, target in BUILDS:
        print(f"UNEXPECTED bytes at 0x{fn:x}:\n  found:    {bytes(b[fn:fn+64]).hex()}\n  expected: {variant(fn, target, PROLOGUE + BODY, 8).hex()}")
    return 1

if __name__ == "__main__":
    sys.exit(main(sys.argv[1]))
