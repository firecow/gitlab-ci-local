import {WriteStreamsMock} from "../../../src/write-streams.js";
import {handler} from "../../../src/handler.js";
import fs from "fs-extra";
import {initSpawnSpy} from "../../mocks/utils.mock.js";
import {WhenStatics} from "../../mocks/when-statics.js";

const cwd = "tests/test-cases/after-script-shell-isolation";
const stateDir = `${cwd}/.gitlab-ci-local`;

beforeAll(async () => {
    initSpawnSpy(WhenStatics.all);
    await fs.rm(stateDir, {recursive: true, force: true});
    await fs.outputFile(`${stateDir}/cache/test-cache/cached.txt`, "previous run\n");
    await handler({
        cwd,
        job: ["test-job"],
        needs: true,
        shellIsolation: true,
        artifactsToSource: false,
    }, new WriteStreamsMock());
});

test("after-script-shell-isolation <test-job> keeps files created by script", async () => {
    expect(await fs.readFile(`${stateDir}/artifacts/test-job/created.txt`, "utf8")).toBe("script\nafter_script\n");
});

test("after-script-shell-isolation <test-job> keeps changes to imported artifacts", async () => {
    expect(await fs.readFile(`${stateDir}/artifacts/test-job/imported.txt`, "utf8")).toBe("build\nscript\n");
});

test("after-script-shell-isolation <test-job> keeps changes to imported cache", async () => {
    expect(await fs.readFile(`${stateDir}/cache/test-cache/cached.txt`, "utf8")).toBe("previous run\nscript\n");
});
