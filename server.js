const express = require("express");
const path = require("path");
const fs = require("fs/promises");
const { AxioDB } = require("axiodb");
const multer = require("multer");
const { error } = require("console");

const app = express();
const PORT = 3000;
const TEMP_DIR = path.join(__dirname, 'temp');

let policies = null;

app.use(express.static(path.join(__dirname, 'public')));

async function ensureTempDir() {
  await fs.mkdir(TEMP_DIR, { recursive: true });
}

async function initDatabase() {
    const db = new AxioDB({HTTP: true, GUI: true});
    const database = await db.createDB("database");
    policies = database.createCollection("policies");
    console.log("AxioDB ready Dashboard : http://localhost:27018");
}

function createUploadMiddleware() {
    return multer({
        dest: TEMP_DIR,
        limits: {fileSize: 50 * 1024 * 1024},
        fileFilter: (req, file, cb) => {
            if (file.mimetype == 'application/pdf') {
                cb(null, true);
            } else {
                cb(new Error('Only PDF Files are allowed'));
            }
        }
    });
}

async function cleanupFile(filePath) {
    if (!filePath) return;
    await fs.rm(filePath, {force: true});
}

async function handleUpload(req, res) {
    if (!req.file) {
        return res.status(400).json({error : "No PDF file uploaded"});
    }
    const maxPage = parseInt(req.query.maxPage, 10) || 5;

    try {
        res.json({
            message: "PDF received successfully",
            fileName: req.file.originalname,
            sizeKB: (req.file.size / 1024).toFixed(2),
            maxPage
        });
    } catch (err) {
        res.status(500).json({ error : err.message });
    } finally {
        await cleanupFile(req.file.path);
    }
}

const upload = createUploadMiddleware();
app.post('/upload', upload.single('pdf'), handleUpload);

async function startServer() {
    try {
        await ensureTempDir();
        await initDatabase();

        app.listen(PORT, () => {
            console.log(`Server running at http://localhost:${PORT}`);
        });
    } catch (err) {
        console.error('Startup failed : ', err);
        process.exit(1);
    }
}

startServer();