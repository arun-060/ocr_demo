const express = require("express");
const path = require("path");
const fs = require("fs/promises");
const { AxioDB } = require("axiodb");
const { domainToASCII } = require("url");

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