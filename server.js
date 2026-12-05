const express = require("express");
const path = require("path");
const fs = require("fs/promises");
const multer = require("multer");
const { AxioDB } = require("axiodb");
const sharp = require("sharp");
const { execFile } = require("child_process");
const { promisify } = require("util");

const app = express();
const MIN_DIGITAL_CHARS = 50;
const PORT = 3000;
const TEMP_DIR = path.join(__dirname, "temp");
const execFileAsync = promisify(execFile);

let policies = null;
let pdfExtract = null;

app.use(express.static(path.join(__dirname, "public")));

async function ensureTempDir() {
  await fs.mkdir(TEMP_DIR, { recursive: true });
}

async function initDatabase() {
  const db = new AxioDB({ HTTP: true, GUI: true });
  const database = await db.createDB("database");
  policies = await database.createCollection("policies");
  console.log("AxioDB ready Dashboard : http://localhost:27018");
}

async function getPdfExtractor() {
  if (!pdfExtract) {
    const mod = await import("pdf.js-extract");
    const PDFExtract = mod.PDFExtract || mod.default?.PDFExtract || mod.default;
    pdfExtract = new PDFExtract();
  }
  return pdfExtract;
}

function createUploadMiddleware() {
  return multer({
    dest: TEMP_DIR,
    limits: { fileSize: 50 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
      if (file.mimetype === "application/pdf") {
        cb(null, true);
      } else {
        cb(new Error("Only PDF Files are allowed"));
      }
    },
  });
}

async function cleanupFile(filePath) {
  if (!filePath) return;
  await fs.rm(filePath, { force: true });
}

async function rasterizePage(pdfPath, pageNumber, outputPrefix) {
  await execFileAsync("pdftoppm", [
    "-png",
    "-r",
    "300",
    "-f",
    String(pageNumber),
    "-l",
    String(pageNumber),
    "-singlefile",
    pdfPath,
    outputPrefix,
  ]);
  return `${outputPrefix}.png`;
}

async function preprocessImage(inputPng, outputPng) {
  await sharp(inputPng).grayscale().normalize().toFile(outputPng);
  return outputPng;
}

async function runTesseractOcr(imagePath) {
  const { stdout } = await execFileAsync(
    "tesseract",
    [imagePath, "stdout", "--psm", "6"],
    { maxBuffer: 10 * 1024 * 1024 }
  );
  return stdout.trim();
}

async function ocrScannedPage(pdfPath, pageNumber, jobId) {
  const prefix = path.join(TEMP_DIR, `${jobId}-p${pageNumber}`);
  const rawPng = `${prefix}.png`;
  const cleanPng = `${prefix}-clean.png`;

  try {
    await rasterizePage(pdfPath, pageNumber, prefix);
    await preprocessImage(rawPng, cleanPng);
    return await runTesseractOcr(cleanPng);
  } finally {
    await cleanupFile(rawPng);
    await cleanupFile(cleanPng);
  }
}

async function extractPdfData(pdfPath) {
  const extractor = await getPdfExtractor();
  return extractor.extract(pdfPath, {});
}

function extractPageDigitalText(page) {
  return (page.content || [])
    .map((item) => item.str)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

function isPageScanned(digitalText) {
  return digitalText.length < MIN_DIGITAL_CHARS;
}

async function processPage(page, pageNumber, pdfPath, jobId) {
  const pageStart = Date.now();
  const digitalText = extractPageDigitalText(page);
  const scanned = isPageScanned(digitalText);

  const text = scanned
    ? await ocrScannedPage(pdfPath, pageNumber, jobId)
    : digitalText;

  return {
    pageNumber,
    method: scanned ? "OCR" : "DIGITAL",
    timeMs: Date.now() - pageStart,
    charCount: text.length,
    text,
  };
}

async function processDocuments(pdfPath, maxPage, jobId) {
  const startTime = Date.now();
  const pdfData = await extractPdfData(pdfPath);
  const totalPages = pdfData.pages.length;
  const pagesToProcess = Math.min(totalPages, maxPage);
  const pages = [];

  for (let i = 0; i < pagesToProcess; i++) {
    const pageResult = await processPage(
      pdfData.pages[i],
      i + 1,
      pdfPath,
      jobId
    );
    pages.push(pageResult);
  }

  return {
    totalPages,
    processedPages: pagesToProcess,
    totalTimeMs: Date.now() - startTime,
    pages,
  };
}

async function handleUpload(req, res) {
  if (!req.file) {
    return res.status(400).json({ error: "No PDF file uploaded" });
  }

  const rawMax = req.query.maxPages ?? req.query.maxPage;
  const maxPage = parseInt(rawMax, 10) || 5;

  try {
    const extraction = await processDocuments(
      req.file.path,
      maxPage,
      req.file.filename
    );
    res.json({
      fileName: req.file.originalname,
      sizeKB: (req.file.size / 1024).toFixed(2),
      maxPage,
      ...extraction,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  } finally {
    await cleanupFile(req.file.path);
  }
}

const upload = createUploadMiddleware();
app.post("/upload", upload.single("pdf"), handleUpload);

async function startServer() {
  try {
    await ensureTempDir();
    await initDatabase();

    app.listen(PORT, () => {
      console.log(`Server running at http://localhost:${PORT}`);
    });
  } catch (err) {
    console.error("Startup failed : ", err);
    process.exit(1);
  }
}

startServer();