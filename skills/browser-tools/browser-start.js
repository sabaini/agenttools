#!/usr/bin/env node

import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import puppeteer from "puppeteer-core";

const useProfile = process.argv[2] === "--profile";

if (process.argv[2] && process.argv[2] !== "--profile") {
	console.log("Usage: browser-start.js [--profile]");
	console.log("\nOptions:");
	console.log("  --profile  Copy your default Chrome/Chromium profile (cookies, logins)");
	process.exit(1);
}

const HOME = process.env.HOME;
const SCRAPING_DIR = path.join(HOME, ".cache/browser-tools");

function commandExists(command) {
	try {
		return execFileSync("command", ["-v", command], { encoding: "utf8", shell: true }).trim();
	} catch {
		return null;
	}
}

function firstExisting(paths) {
	return paths.find((candidate) => candidate && existsSync(candidate));
}

function findChromeExecutable() {
	const envChrome = process.env.BROWSER_TOOLS_CHROME || process.env.CHROME_PATH || process.env.PUPPETEER_EXECUTABLE_PATH;
	if (envChrome) {
		return envChrome;
	}

	if (process.platform === "darwin") {
		return firstExisting([
			"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
			"/Applications/Chromium.app/Contents/MacOS/Chromium",
		]);
	}

	if (process.platform === "win32") {
		return firstExisting([
			path.join(process.env.PROGRAMFILES || "", "Google/Chrome/Application/chrome.exe"),
			path.join(process.env["PROGRAMFILES(X86)"] || "", "Google/Chrome/Application/chrome.exe"),
			path.join(process.env.LOCALAPPDATA || "", "Google/Chrome/Application/chrome.exe"),
		]);
	}

	return firstExisting([
		commandExists("google-chrome"),
		commandExists("google-chrome-stable"),
		commandExists("chromium"),
		commandExists("chromium-browser"),
		commandExists("chrome"),
	]);
}

function findProfileDir() {
	if (process.env.BROWSER_TOOLS_PROFILE_DIR) {
		return process.env.BROWSER_TOOLS_PROFILE_DIR;
	}

	if (process.platform === "darwin") {
		return firstExisting([
			path.join(HOME, "Library/Application Support/Google/Chrome"),
			path.join(HOME, "Library/Application Support/Chromium"),
		]);
	}

	if (process.platform === "win32") {
		return firstExisting([
			path.join(process.env.LOCALAPPDATA || "", "Google/Chrome/User Data"),
			path.join(process.env.LOCALAPPDATA || "", "Chromium/User Data"),
		]);
	}

	return firstExisting([
		path.join(HOME, ".config/google-chrome"),
		path.join(HOME, ".config/chromium"),
		path.join(HOME, ".var/app/com.google.Chrome/config/google-chrome"),
		path.join(HOME, ".var/app/org.chromium.Chromium/config/chromium"),
	]);
}

// Check if already running on :9222
try {
	const browser = await puppeteer.connect({
		browserURL: "http://localhost:9222",
		defaultViewport: null,
	});
	await browser.disconnect();
	console.log("✓ Chrome already running on :9222");
	process.exit(0);
} catch {}

// Setup profile directory
mkdirSync(SCRAPING_DIR, { recursive: true });

// Remove SingletonLock to allow new instance
for (const file of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) {
	rmSync(path.join(SCRAPING_DIR, file), { force: true });
}

if (useProfile) {
	const profileDir = findProfileDir();
	if (!profileDir || !existsSync(profileDir)) {
		console.error("✗ Could not find a Chrome/Chromium profile directory to copy.");
		console.error("  Set BROWSER_TOOLS_PROFILE_DIR to the profile user-data directory and try again.");
		process.exit(1);
	}

	const rsync = commandExists("rsync");
	if (!rsync) {
		console.error("✗ rsync is required to copy a browser profile, but it was not found.");
		process.exit(1);
	}

	console.log(`Syncing profile from ${profileDir}...`);
	execFileSync(
		rsync,
		[
			"-a",
			"--delete",
			"--exclude=SingletonLock",
			"--exclude=SingletonSocket",
			"--exclude=SingletonCookie",
			"--exclude=*/Sessions/*",
			"--exclude=*/Current Session",
			"--exclude=*/Current Tabs",
			"--exclude=*/Last Session",
			"--exclude=*/Last Tabs",
			`${profileDir.replace(/\/$/, "")}/`,
			`${SCRAPING_DIR}/`,
		],
		{ stdio: "inherit" },
	);
}

const chrome = findChromeExecutable();
if (!chrome) {
	console.error("✗ Could not find Chrome/Chromium executable.");
	console.error("  Set BROWSER_TOOLS_CHROME, CHROME_PATH, or PUPPETEER_EXECUTABLE_PATH and try again.");
	process.exit(1);
}

// Start Chrome with flags to force new instance
spawn(
	chrome,
	[
		"--remote-debugging-port=9222",
		`--user-data-dir=${SCRAPING_DIR}`,
		"--no-first-run",
		"--no-default-browser-check",
	],
	{ detached: true, stdio: "ignore" },
).unref();

// Wait for Chrome to be ready
let connected = false;
for (let i = 0; i < 30; i++) {
	try {
		const browser = await puppeteer.connect({
			browserURL: "http://localhost:9222",
			defaultViewport: null,
		});
		await browser.disconnect();
		connected = true;
		break;
	} catch {
		await new Promise((r) => setTimeout(r, 500));
	}
}

if (!connected) {
	console.error("✗ Failed to connect to Chrome");
	process.exit(1);
}

console.log(`✓ Chrome started on :9222${useProfile ? " with your profile" : ""}`);
