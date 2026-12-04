import sharp from "sharp";
sharp.concurrency(1);
const source = await sharp({ create: { width: 64, height: 48, channels: 3, background: { r: 200, g: 40, b: 10 } } }).png().toBuffer();
const { info } = await sharp(source).resize(16, 12).png().toBuffer({ resolveWithObject: true });
console.log(JSON.stringify({ width: info.width, height: info.height, format: info.format, arch: process.arch, uid: process.getuid(), vips: sharp.versions.vips }));
