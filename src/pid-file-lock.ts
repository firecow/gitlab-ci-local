import fs from "fs-extra";
import path from "node:path";
import {randomInt} from "node:crypto";
import {setTimeout} from "node:timers/promises";

const LOCK_TIMEOUT_MS = 30_000;
const LOCK_RETRY_BASE_MS = 50;
const LOCK_RETRY_MAX_MS = 500;

const acquireLock = (lockPath: string): boolean => {
    try {
        fs.writeFileSync(lockPath, `${process.pid}`, {flag: "wx"});
        return true;
    } catch (err: any) {
        if (err.code === "EEXIST") {
            return false;
        }
        throw err;
    }
};

const tryRemoveStaleLock = (lockPath: string): boolean => {
    let content: string;
    try {
        content = fs.readFileSync(lockPath, "utf8").trim();
    } catch {
        return true;
    }

    const pid = Number.parseInt(content, 10);
    if (Number.isNaN(pid)) {
        try {
            fs.unlinkSync(lockPath);
        } catch {
            // Another process already cleaned it up
        }
        return true;
    }

    try {
        process.kill(pid, 0);
        return false;
    } catch (err: any) {
        if (err.code !== "ESRCH") {
            return false;
        }
    }

    try {
        fs.unlinkSync(lockPath);
    } catch {
        // Another process already cleaned it up
    }
    return true;
};

export const withFileLock = async <T>(lockPath: string, fn: () => Promise<T>, timeoutMs = LOCK_TIMEOUT_MS): Promise<T> => {
    await fs.ensureDir(path.dirname(lockPath));
    const startTime = Date.now();

    while (!acquireLock(lockPath)) {
        if (Date.now() - startTime > timeoutMs) {
            throw new Error(`Timed out waiting for lock: ${lockPath}`);
        }

        if (tryRemoveStaleLock(lockPath)) {
            continue;
        }

        const jitter = randomInt(LOCK_RETRY_BASE_MS, LOCK_RETRY_MAX_MS);
        await setTimeout(jitter);
    }

    try {
        return await fn();
    } finally {
        try {
            fs.unlinkSync(lockPath);
        } catch {
            // Lock already removed
        }
    }
};
