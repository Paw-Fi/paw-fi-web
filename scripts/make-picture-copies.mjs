// Makes the WebP copies the website shows instead of its large pictures. Run it
// after adding or changing an article cover or a picture named below:
//
//   node scripts/make-picture-copies.mjs
//   node scripts/make-picture-copies.mjs --check   (only says if it is needed)
//
// The originals stay: search engines and link previews keep their addresses.
import { createHash } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, extname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { createServer } from "vite";

const root = fileURLToPath(new URL("../", import.meta.url));
const COPIES = "src/assets/copies";
const COVER_LIST = "src/data/blogs/cover-copies.generated.ts";
const TEXT_LIST = "src/data/picture-copies.generated.ts";

/** Wide pictures: a card, a phone, and the full width for a computer. */
const WIDTHS = [800, 1200];
/** Shown 208 pixels wide at most. */
const PORTRAIT_WIDTHS = [624];

/** Pictures of one fixed size: three times the size they are shown in. */
const FIXED = {
  "src/assets/images/blogs/roe.jpg": 192,
  "src/assets/images/logo/finni.png": 192,
  "src/assets/images/logo/moneko.png": 96,
  "src/assets/images/logo/moneko-avatar.gif": 120,
  "src/assets/images/index/3-moneko.svg": 187,
  "src/assets/images/index/lunch-receipt.jpeg": 660,
  "src/assets/videos/mockups/1.png": 800,
  "src/assets/videos/mockups/2.png": 800,
  "src/assets/videos/mockups/3.png": 800,
  "src/assets/videos/mockups/5.png": 800,
  "src/assets/videos/mockups/6.png": 800,
  "src/assets/videos/mockups/7.png": 800,
  "src/assets/videos/mockups/8.png": 800,
  "public/images/about/moneko-blink.gif": 432,
};

const isPicture = (file) => /\.(png|jpe?g)$/i.test(file);
const picturesIn = (directory) =>
  readdirSync(join(root, directory), { recursive: true })
    .map((file) => join(directory, String(file)))
    .filter(isPicture)
    .sort();

/** Pictures inside texts and on the about page, by their public address. */
const TEXT_PICTURES = [
  ...picturesIn("public/help"),
  ...picturesIn("public/images/about"),
  "public/blogs/create-new-shortcut.jpeg",
  "public/blogs/email_receipt_capture.png",
  "public/blogs/settings.png",
];

const slug = (path) =>
  relative(".", path)
    .slice(0, -extname(path).length)
    .replace(/^(public|src\/assets(\/images)?|Documentation\/imgs)\//, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

const written = new Set();
let before = 0;
let after = 0;

async function copy(source, width, target) {
  const animated = extname(source) === ".gif";
  let picture = sharp(join(root, source), {
    animated,
    limitInputPixels: false,
  });
  if (!animated && (await picture.stats()).isOpaque) {
    picture = picture.removeAlpha();
  }
  const { size } = await picture
    .resize({ width, withoutEnlargement: true })
    .webp({ quality: 82, effort: 6, smartSubsample: true })
    .toFile(join(root, COPIES, target));
  after += size;
  written.add(target);
  return target;
}

/** The copies of a wide picture, smallest first: `[file, width][]`. */
async function wideCopies(source) {
  const { width, height } = await sharp(join(root, source)).metadata();
  before += statSync(join(root, source)).size;
  const widths = source.includes("/profile-")
    ? PORTRAIT_WIDTHS
    : [...WIDTHS.filter((candidate) => candidate < width * 0.85), width];
  const files = await Promise.all(
    widths.map((candidate) =>
      copy(source, candidate, `${slug(source)}-${candidate}.webp`),
    ),
  );
  return { width, height, files: files.map((file, i) => [file, widths[i]]) };
}

/** Article covers by the file each article names. */
async function coverFiles() {
  const vite = await createServer({
    root,
    configFile: false,
    cacheDir: "node_modules/.vite-tests",
    resolve: {
      alias: {
        "@": join(root, "src"),
        "@assets": join(root, "src/assets"),
      },
    },
    server: { middlewareMode: true },
    appType: "custom",
    logLevel: "error",
  });
  try {
    const { blogs } = await vite.ssrLoadModule("/src/data/blogs/blogs.ts");
    const covers = new Set(blogs.map((blog) => decodeURI(blog.coverImage)));
    return [...covers].filter((cover) => cover.startsWith("/")).sort();
  } finally {
    await vite.close();
  }
}

const covers = (await coverFiles()).map((address) => {
  // The build gives an imported original an address of its own, so the list is
  // keyed by the import: a changed cover never shows an old copy.
  const isImported = /^\/(src|Documentation)\//.test(address);
  return {
    address,
    isImported,
    source: isImported ? address.slice(1) : `public${address}`,
  };
});

/** Changes with every original and with the sizes asked for. */
const fingerprint = createHash("sha256").update(
  JSON.stringify([WIDTHS, PORTRAIT_WIDTHS, FIXED]),
);
for (const source of [
  ...Object.keys(FIXED),
  ...covers.map((cover) => cover.source),
  ...TEXT_PICTURES,
]) {
  fingerprint.update(source).update(readFileSync(join(root, source)));
}
const HEADER = `// Generated by scripts/make-picture-copies.mjs. Do not edit.
// Originals: ${fingerprint.digest("hex")}
`;

if (process.argv.includes("--check")) {
  const isCurrent = [COVER_LIST, TEXT_LIST].every((list) =>
    readFileSync(join(root, list), "utf8").startsWith(HEADER),
  );
  if (!isCurrent) {
    console.error(
      "A picture changed. Run: node scripts/make-picture-copies.mjs",
    );
  }
  process.exit(isCurrent ? 0 : 1);
}

const copyImport = (name, file) =>
  `import ${name} from "@/assets/copies/${file}";\n`;
const srcSet = (names, files) =>
  `\`${files.map(([, width], i) => `\${${names[i]}} ${width}w`).join(", ")}\``;

mkdirSync(join(root, COPIES), { recursive: true });

// 1. Pictures of one fixed size, imported where they are shown.
for (const [source, width] of Object.entries(FIXED)) {
  before += statSync(join(root, source)).size;
  await copy(source, width, `${slug(source)}.webp`);
}

// 2. Article covers.
{
  let imports = "";
  let entries = "";
  for (const [index, { address, isImported, source }] of covers.entries()) {
    const { files } = await wideCopies(source);
    const names = files.map(([, width]) => `cover${index}w${width}`);
    if (isImported) {
      const path = relative(dirname(COVER_LIST), source);
      imports += `import cover${index} from ${JSON.stringify(path)};\n`;
    }
    files.forEach(([file], i) => (imports += copyImport(names[i], file)));
    const key = isImported ? `[cover${index}]` : JSON.stringify(address);
    entries += `  ${key}: ${srcSet(names, files)},\n`;
  }
  writeFileSync(
    join(root, COVER_LIST),
    `${HEADER}${imports}
/** The \`srcSet\` of an article cover, by the address of the original. */
export const coverCopies: Readonly<Record<string, string>> = {
${entries}};
`,
  );
}

// 3. Pictures inside texts, by the address the text names.
{
  let imports = "";
  let entries = "";
  for (const [index, source] of TEXT_PICTURES.entries()) {
    const { width, height, files } = await wideCopies(source);
    const names = files.map(([, w]) => `picture${index}w${w}`);
    files.forEach(([file], i) => (imports += copyImport(names[i], file)));
    const address = encodeURI(source.slice("public".length));
    entries += `  ${JSON.stringify(address)}: {
    width: ${width},
    height: ${height},
    srcSet: ${srcSet(names, files)},
  },\n`;
  }
  writeFileSync(
    join(root, TEXT_LIST),
    `${HEADER}${imports}
export interface PictureCopies {
  width: number;
  height: number;
  srcSet: string;
}

/** Size and copies of a picture, by its address on the website. */
export const pictureCopies: Readonly<Record<string, PictureCopies>> = {
${entries}};
`,
  );
}

for (const file of readdirSync(join(root, COPIES))) {
  if (!written.has(file)) rmSync(join(root, COPIES, file));
}
const megabytes = (bytes) => `${(bytes / 1e6).toFixed(1)} MB`;
console.log(
  `${written.size} copies, ${megabytes(after)} in all; the originals are ${megabytes(before)}`,
);
