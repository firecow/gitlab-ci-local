import {WriteStreamsMock} from "../../../src/write-streams.js";
import {handler} from "../../../src/handler.js";
import {initSpawnSpy} from "../../mocks/utils.mock.js";
import {WhenStatics} from "../../mocks/when-statics.js";
import {Shell} from "../../../src/shell.js";
import fs from "fs-extra";
import chalk from "chalk-template";
import {AssertionError} from "assert";

const originalDir = process.cwd();
const currentRelativeDir = "tests/test-cases/argv-cwd/dummy";

beforeAll(() => {
    initSpawnSpy(WhenStatics.all);
});

describe("fallback cwd", () => {
    beforeEach(() => {
        fs.mkdirSync(currentRelativeDir, {recursive: true});
    });

    afterEach(() => {
        process.chdir(originalDir);
        fs.rmSync("tests/test-cases/argv-cwd/.git", {recursive: true, force: true});
        fs.rmSync(currentRelativeDir, {recursive: true});
    });

    test("fallbacks to git root directory", async () => {
        process.chdir(currentRelativeDir);
        await Shell.bash("cd .. && git init");

        const writeStreams = new WriteStreamsMock();
        await handler({
            preview: true,
        }, writeStreams);

        const expected = `---
stages:
  - .pre
  - build
  - test
  - deploy
  - .post
job:
  script:
    - echo hello world`;
        expect(writeStreams.stdoutLines[0]).toEqual(expected);
    });

    test("won't fallback if cwd has .gitlab-ci.yml", async () => {
        process.chdir(currentRelativeDir);
        await Shell.bash("cd .. && git init");
        await Shell.bash("cp ../.gitlab-ci-2.yml .gitlab-ci.yml");

        const writeStreams = new WriteStreamsMock();
        await handler({
            preview: true,
        }, writeStreams);

        const expected = `---
stages:
  - .pre
  - build
  - test
  - deploy
  - .post
job:
  script:
    - echo dlrow olleh`;

        expect(writeStreams.stdoutLines[0]).toEqual(expected);
    });

    test("won't fallback if not inside git repository", async () => {
        const {stdout: tmpDir} = await Shell.bash("mktemp -d");
        process.chdir(tmpDir);

        const writeStreams = new WriteStreamsMock();
        const e: any = await handler({
            preview: true,
        }, writeStreams).then(() => null, (error: unknown) => error);
        expect(e).toBeInstanceOf(AssertionError);
        expect(e.message).toContain(chalk`${tmpDir}/.gitlab-ci.yml could not be found`);
    });

    test("won't fallback if --file flag is set", async () => {
        process.chdir(currentRelativeDir);
        await Shell.bash("cd .. && git init");

        const writeStreams = new WriteStreamsMock();
        const e: any = await handler({
            file: ".gitlab-ci.yml",
            preview: true,
        }, writeStreams).then(() => null, (error: unknown) => error);
        expect(e).toBeInstanceOf(AssertionError);
        expect(e.message).toEqual(chalk`${originalDir}/${currentRelativeDir}/.gitlab-ci.yml could not be found`);
    });

    test("won't fallback if --cwd flag is set", async () => {
        process.chdir(currentRelativeDir);
        await Shell.bash("cd .. && git init");

        const writeStreams = new WriteStreamsMock();
        const e: any = await handler({
            cwd: "",
            preview: true,
        }, writeStreams).then(() => null, (error: unknown) => error);
        expect(e).toBeInstanceOf(AssertionError);
        expect(e.message).toEqual(chalk`${originalDir}/${currentRelativeDir}/.gitlab-ci.yml could not be found`);
    });

});
