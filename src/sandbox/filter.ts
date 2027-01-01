// Classic BPF for seccomp_data (Linux UAPI, little endian). Network namespaces
// alone do not confine e.g. AF_VSOCK. Disable alternate syscall ABIs and async
// socket creation too. Do not expose the launching user's kernel keyrings.
export function sandboxFilter() {
    const arm = process.arch === "arm64";
    const arch = arm ? 0xc00000b7 : 0xc000003e;
    const socket = arm ? 198 : 41;
    const blocked = [
        // add_key, request_key, keyctl, ptrace, process_vm_readv/writev
        ...(arm
            ? [217, 218, 219, 117, 270, 271]
            : [248, 249, 250, 101, 310, 311]),
        425, // io_uring_setup
        438, // pidfd_getfd
    ];
    const instructions: number[][] = [];
    const load = (offset: number) => instructions.push([0x20, 0, 0, offset]);
    const equal = (value: number, yes: number, no: number) =>
        instructions.push([0x15, yes, no, value]);
    const deny = () => instructions.push([0x06, 0, 0, 0x00050001]); // EPERM
    load(4); // arch
    equal(arch, 1, 0);
    deny();
    load(0); // syscall number
    instructions.push([0x35, 0, 1, 0x40000000]); // x32 ABI
    deny();
    for (const number of blocked) {
        equal(number, 0, 1);
        deny();
    }
    equal(socket, 0, 5);
    load(16); // args[0]: socket domain
    equal(1, 3, 0); // UNIX
    equal(2, 2, 0); // INET
    equal(10, 1, 0); // INET6
    deny();
    instructions.push([0x06, 0, 0, 0x7fff0000]); // ALLOW
    const bytes = Buffer.alloc(instructions.length * 8);
    instructions.forEach(([opcode, yes, no, value], index) => {
        const offset = index * 8;
        bytes.writeUInt16LE(opcode, offset);
        bytes[offset + 2] = yes;
        bytes[offset + 3] = no;
        bytes.writeUInt32LE(value, offset + 4);
    });
    return bytes;
}
