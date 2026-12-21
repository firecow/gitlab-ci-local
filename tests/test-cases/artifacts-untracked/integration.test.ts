import fs from "fs-extra";
import {handler} from "../../../src/handler.js";
import {WriteStreamsMock} from "../../../src/write-streams.js";

const cwd = "tests/test-cases/artifacts-untracked";

test("collects regular and ignored untracked files", async () => {
    const writeStreams = new WriteStreamsMock();
    await handler({
        cwd,
        job: ["consume"],
        needs: true,
        shellIsolation: true,
        artifactsToSource: false,
        noColor: true,
    }, writeStreams);

    const archive = `${cwd}/.gitlab-ci-local/artifacts/build`;
    expect(await fs.readFile(`${archive}/generated.txt`, "utf8")).toBe("generated\n");
    expect(await fs.readFile(`${archive}/out/binary`, "utf8")).toBe("built\n");
    expect(await fs.pathExists(`${archive}/.gitlab-ci.yml`)).toBe(false);
    expect(writeStreams.stdoutLines.join("\n")).toContain(" PASS  consume");
});

test("merges untracked files with paths and applies exclude", async () => {
    const writeStreams = new WriteStreamsMock();
    await handler({
        cwd,
        job: ["consume-with-paths"],
        needs: true,
        shellIsolation: true,
        artifactsToSource: false,
        noColor: true,
        stateDir: ".gitlab-ci-local-merge",
    }, writeStreams);

    const archive = `${cwd}/.gitlab-ci-local-merge/artifacts/build-with-paths`;
    expect(await fs.readFile(`${archive}/generated.txt`, "utf8")).toBe("generated\n");
    expect(await fs.pathExists(`${archive}/.gitlab-ci.yml`)).toBe(true);
    expect(await fs.pathExists(`${archive}/out/binary`)).toBe(false);
    expect(writeStreams.stdoutLines.join("\n")).toContain(" PASS  consume-with-paths");
});
