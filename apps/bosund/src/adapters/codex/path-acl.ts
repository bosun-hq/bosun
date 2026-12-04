import { dlopen, ptr, read, type Pointer } from "bun:ffi";
import { constants } from "node:os";

const ACL_TYPE_EXTENDED = 0x100;
const ACL_FIRST_ENTRY = 0;
const ACL_NEXT_ENTRY = -1;
const ACL_EXTENDED_ALLOW = 1;
const ACL_EXTENDED_DENY = 2;
// Darwin sys/acl.h bits for read/list, execute/search, attributes, security and synchronization.
const readPermissions = [1n, 3n, 7n, 9n, 11n, 20n].reduce((mask, bit) => mask | (1n << bit), 0n);

function loadDarwinAcl() {
  return dlopen("/usr/lib/libSystem.B.dylib", {
    acl_get_link_np: { args: ["ptr", "i32"], returns: "ptr" },
    acl_get_entry: { args: ["ptr", "i32", "ptr"], returns: "i32" },
    acl_get_tag_type: { args: ["ptr", "ptr"], returns: "i32" },
    acl_get_permset_mask_np: { args: ["ptr", "ptr"], returns: "i32" },
    acl_free: { args: ["ptr"], returns: "i32" },
    __error: { args: [], returns: "ptr" },
  }).symbols;
}

let darwinAcl: ReturnType<typeof loadDarwinAcl> | undefined;

/** Darwin ACL grants can allow writes that do not appear in the POSIX mode. */
export function hasSafeWriteAcl(path: string): boolean {
  if (process.platform !== "darwin") return true;
  const native = darwinAcl ??= loadDarwinAcl();
  const pathBytes = Buffer.from(path + "\0");
  const acl = native.acl_get_link_np(ptr(pathBytes), ACL_TYPE_EXTENDED);
  // Darwin returns ENOENT when an existing path has no extended ACL.
  if (!acl) return read.i32(native.__error()!) === constants.errno.ENOENT;

  try {
    const entryPointer = new Uint8Array(8);
    const tag = new Int32Array(1);
    const permissions = new BigUint64Array(1);
    let entryId = ACL_FIRST_ENTRY;
    while (native.acl_get_entry(acl, entryId, ptr(entryPointer)) === 0) {
      entryId = ACL_NEXT_ENTRY;
      const entry = read.ptr(ptr(entryPointer)) as Pointer;
      if (!entry || native.acl_get_tag_type(entry, ptr(tag)) !== 0) return false;
      if (tag[0] === ACL_EXTENDED_DENY) continue;
      if (tag[0] !== ACL_EXTENDED_ALLOW || native.acl_get_permset_mask_np(entry, ptr(permissions)) !== 0 ||
          (permissions[0]! & ~readPermissions) !== 0n) return false;
    }
    return read.i32(native.__error()!) === constants.errno.EINVAL;
  } finally {
    native.acl_free(acl);
  }
}
