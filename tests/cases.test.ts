import {vi} from "vitest";
import {WriteStreamsMock} from "../src/write-streams.js";
import chalk from "chalk-template";
import {handler} from "../src/handler.js";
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
    const writeStreams = new WriteStreamsMock();
    const e: any = await handler({
        cwd: "something/unknown-directory",
    }, writeStreams).then(() => null, (error: unknown) => error);
    expect(e).toBeInstanceOf(AssertionError);
    expect(e.message).toBe(chalk`${process.cwd()}/something/unknown-directory is not a directory`);
});

test.concurrent("docs (no .gitlab-ci.yml)", async () => {
    const writeStreams = new WriteStreamsMock();
    const e: any = await handler({
        cwd: "docs",
    }, writeStreams).then(() => null, (error: unknown) => error);
    expect(e).toBeInstanceOf(AssertionError);
    expect(e.message).toBe(chalk`${process.cwd()}/docs/.gitlab-ci.yml could not be found`);
});

test.concurrent("empty .gitlab-ci.yml", async () => {
    const writeStreams = new WriteStreamsMock();
    await expect(handler({
        file: dummyGitlabCiYmlPath,
    }, writeStreams)).resolves.toBeUndefined();
});
