import {WriteStreamsMock} from "../../../src/write-streams.js";
import {handler} from "../../../src/handler.js";
import {initSpawnSpy} from "../../mocks/utils.mock.js";
import {WhenStatics} from "../../mocks/when-statics.js";

beforeAll(() => {
    initSpawnSpy(WhenStatics.all);
});

test.concurrent("rules-exists", async () => {
    const writeStreams = new WriteStreamsMock();
    await handler({
        cwd: "tests/test-cases/rules-exists",
        stateDir: ".gitlab-ci-local-rules-exists",
    }, writeStreams);

    const output = writeStreams.stdoutLines.join();
    expect(output).toContain("File Executed!");
    expect(output).toContain("Directory Executed!");
    expect(output).toContain("Directory Recursive Executed!");
    expect(output).toContain("existsDir/existDirNested/recursive.file successfully found, even though dir value was found via variable");
    expect(output).not.toContain("File Skipped!");
    expect(output).not.toContain("Directory Skipped!");
    expect(output).not.toContain("Directory Recursive Skipped!");
    expect(output).not.toContain("rule-exist-empty-string Executed!");
    expect(output).toContain("rules:exists:paths works!");
    expect(output).toContain("existsDir/existDirNested/recursive.file successfully found through the paths form");
    expect(output).toContain("matrix job found existsDir/existDirNested/recursive.file");
    expect(output).not.toContain("matrix job found notExistsDir/recursive.file");
    expect(output).toContain("reference job found existsDir/existDirNested/recursive.file");
    expect(output).not.toContain("reference job found notExistsDir/recursive.file");
});
