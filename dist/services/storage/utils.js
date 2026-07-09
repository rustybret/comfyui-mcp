import { Readable } from "node:stream";
export function safeErrorDetails(err) {
    if (!err || typeof err !== "object")
        return {};
    const record = err;
    const metadata = record.$metadata;
    return {
        name: typeof record.name === "string" ? record.name : undefined,
        code: typeof record.Code === "string"
            ? record.Code
            : typeof record.code === "string"
                ? record.code
                : undefined,
        status: metadata?.httpStatusCode,
    };
}
export function bodyToReadable(body) {
    if (body instanceof Readable)
        return body;
    if (body instanceof Uint8Array)
        return Readable.from(body);
    if (body && typeof body.transformToByteArray === "function") {
        return Readable.from((async function* () {
            yield await body
                .transformToByteArray();
        })());
    }
    return Readable.fromWeb(body);
}
export function normalizePrefix(prefix) {
    if (!prefix)
        return "";
    return prefix.replace(/^\/+/, "").replace(/\/+$/, "");
}
export function withPrefix(prefix, filename) {
    const clean = normalizePrefix(prefix);
    return clean ? `${clean}/${filename}` : filename;
}
//# sourceMappingURL=utils.js.map