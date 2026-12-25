import fs from "fs-extra";
import {WriteStreamsMock} from "../../../src/write-streams.js";
import {handler} from "../../../src/handler.js";
import {initSpawnSpy} from "../../mocks/utils.mock.js";
import {WhenStatics} from "../../mocks/when-statics.js";

const cwd = "tests/test-cases/rules-exists-untracked";

beforeAll(() => {
    initSpawnSpy(WhenStatics.all);
    fs.outputFileSync(`${cwd}/untracked/file.txt`, "");
});

afterAll(() => {
    fs.removeSync(`${cwd}/untracked`);
});

test.concurrent("rules:exists only matches tracked files", async () => {
    const writeStreams = new WriteStreamsMock();
    await handler({cwd, list: true, stateDir: ".gitlab-ci-local-rules-exists-untracked"}, writeStreams);

    const output = writeStreams.stdoutLines.join("\n");
    expect(output).toContain("exists-tracked");
    expect(output).toContain("exists-symlinked-dir");
    expect(output).not.toContain("exists-untracked");
});
