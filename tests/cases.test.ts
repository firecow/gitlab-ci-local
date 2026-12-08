import {vi} from "vitest";
import {WriteStreamsMock} from "../src/write-streams.js";
import chalk from "chalk-template";
import {handler} from "../src/handler.js";
import assert from "assert";
import {AssertionError} from "assert";
import fs from "fs-extra";

const dummyGitlabCiYmlPath = "tests/test-cases/.empty-gitlab-ci.yml";
beforeAll(() => {
    fs.createFileSync(dummyGitlabCiYmlPath);
});

afterAll(() => {
    fs.removeSync(dummyGitlabCiYmlPath);
});

test.concurrent("--completion", async () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    const writeStreams = new WriteStreamsMock();
    await handler({
        completion: true,
    }, writeStreams);
    expect(console.log).toHaveBeenCalledTimes(1);
    spy.mockRestore();
});

test.concurrent("something/unknown-directory (non-existing dir)", async () => {
    try {
        const writeStreams = new WriteStreamsMock();
        await handler({
            cwd: "something/unknown-directory",
        }, writeStreams);
        expect(true).toBe(false);
    } catch (e) {
        assert.ok(e instanceof AssertionError, "e is not instanceof AssertionError");
        expect(e.message).toBe(chalk`${process.cwd()}/something/unknown-directory is not a directory`);
    }
});

test.concurrent("docs (no .gitlab-ci.yml)", async () => {
    try {
        const writeStreams = new WriteStreamsMock();
        await handler({
            cwd: "docs",
        }, writeStreams);
        expect(true).toBe(false);
    } catch (e) {
        assert.ok(e instanceof AssertionError, "e is not instanceof AssertionError");
        expect(e.message).toBe(chalk`${process.cwd()}/docs/.gitlab-ci.yml could not be found`);
    }
});

test.concurrent("empty .gitlab-ci.yml", async () => {
    const writeStreams = new WriteStreamsMock();
    await handler({
        file: dummyGitlabCiYmlPath,
    }, writeStreams);
});
