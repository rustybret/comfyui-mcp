export function arrayBufferToBase64(buffer) {
    return Buffer.from(buffer).toString("base64");
}
export function base64ToDataUrl(base64, mime) {
    return `data:${mime};base64,${base64}`;
}
export function arrayBufferToDataUrl(buffer, mime) {
    return base64ToDataUrl(arrayBufferToBase64(buffer), mime);
}
//# sourceMappingURL=image.js.map