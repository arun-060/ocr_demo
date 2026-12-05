const express = require("express");
const path = require("path");
const fs = require("fs/promises");
const multer = require("multer");
const { AxioDB } = require("axiodb");
const sharp = require("sharp");
const { execFile, spawn } = require("child_process");
const { promisify } = require("util");
const os = require("os")

const app = express();
const MIN_DIGITAL_CHARS = 50;
const PORT = 3000;
const TEMP_DIR = path.join(__dirname, "temp");
const execFileAsync = promisify(execFile);
const CONCURRENCY = Math.max(1, os.availableParallelism() - 1);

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
        "-gray",
        "-r", "300",
        "-f", String(pageNumber),
        "-l", String(pageNumber),
        "-singlefile",
        pdfPath,
        outputPrefix,
    ]);
    return `${outputPrefix}.pgm`;
}

async function preprocessImage(inputPng, outputPng) {
    await sharp(inputPng).grayscale().normalize().toFile(outputPng);
    return outputPng;
}

async function runTesseractOcr(imagePath) {
    const { stdout } = await execFileAsync(
        "tesseract",
        [imagePath, "stdout", "--psm", "6"],
        {
            maxBuffer: 10 * 1024 * 1024,
            env: { ...process.env, OMP_THREAD_LIMIT: "1" }
        }
    );
    return stdout.trim();
}

function ocrScannedPage(pdfPath, pageNumber, singleThreaded) {
    return new Promise((resolve, reject) => {
        const pdftoppm = spawn("pdftoppm", [
            "-gray",
            "-r", "300",
            "-f", String(pageNumber),
            "-l", String(pageNumber),
            pdfPath,
        ]);

        const env = singleThreaded
            ? { ...process.env, OMP_THREAD_LIMIT: "1" }
            : process.env;

        const tesseract = spawn(
            "tesseract",
            ["stdin", "stdout", "--psm", "6"],
            { env }
        );

        pdftoppm.stdout.pipe(tesseract.stdin);

        let output = "";
        let errOutput = "";

        tesseract.stdout.on("data", (chunk) => (output += chunk.toString()));
        tesseract.stderr.on("data", (chunk) => (errOutput += chunk.toString()));

        pdftoppm.on("error", reject);
        tesseract.on("error", reject);

        tesseract.on("close", (code) => {
            if (code !== 0) {
                return reject(new Error(`Tesseract exited with ${code}: ${errOutput}`));
            }
            resolve(output.trim());
        });
    });
}

async function extractPdfData(pdfPath, maxPage) {
    const extractor = await getPdfExtractor();
    return extractor.extract(pdfPath, { firstPage: 1, lastPage: maxPage });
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

async function processPage(page, pageNumber, pdfPath, singleThreaded) {
    const pageStart = Date.now();
    const digitalText = extractPageDigitalText(page);
    const scanned = isPageScanned(digitalText);

    const text = scanned
        ? await ocrScannedPage(pdfPath, pageNumber, singleThreaded)
        : digitalText;

    return {
        pageNumber,
        method: scanned ? "OCR" : "DIGITAL",
        timeMs: Date.now() - pageStart,
        charCount: text.length,
        text,
    };
}

async function processDocuments(pdfPath, maxPage) {
    const startTime = Date.now();
    const pdfData = await extractPdfData(pdfPath, maxPage);
    const totalPages = pdfData.pages.length;
    const pagesToProcess = Math.min(totalPages, maxPage);
    const pages = new Array(pagesToProcess);

    const workerCount = Math.min(CONCURRENCY, pagesToProcess);
    const singleThreaded = workerCount > 1;
    let nextIndex = 0;

    async function worker() {
        while (nextIndex < pagesToProcess) {
            const i = nextIndex++;
            pages[i] = await processPage(pdfData.pages[i], i + 1, pdfPath, singleThreaded);
        }
    }

    await Promise.all(Array.from({ length: workerCount }, () => worker()));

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
        const extraction = await processDocuments(req.file.path, maxPage);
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