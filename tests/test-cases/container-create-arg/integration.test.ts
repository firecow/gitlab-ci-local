import {WriteStreamsMock} from "../../../src/write-streams.js";
import {handler} from "../../../src/handler.js";
import {splitSemicolonEnvVars} from "../../../src/argv.js";
import chalk from "chalk-template";
import fs from "fs-extra";
import {initBashSpy, initSpawnSpy} from "../../mocks/utils.mock.js";
import {WhenStatics} from "../../mocks/when-statics.js";

const envValue = "--env;EXTRA=it's  extra";
const envArgv = {containerCreateArg: [envValue]};
splitSemicolonEnvVars(envArgv, new Set(["containerCreateArg"]), {GCL_CONTAINER_CREATE_ARG: envValue});

test.each([
    ["--container-create-arg", {containerCreateArg: ["--env", "EXTRA=it's  extra"]}],
    ["GCL_CONTAINER_CREATE_ARG", envArgv],
])("container-create-arg <test-job> %s", async (_, argv) => {
    const spawnSpy = initSpawnSpy(WhenStatics.all);
    const bashSpy = initBashSpy([]);
    const stateDir = "tests/test-cases/container-create-arg/.gitlab-ci-local";
    await fs.remove(stateDir);

    const writeStreams = new WriteStreamsMock();
    await handler({
        cwd: "tests/test-cases/container-create-arg",
        job: ["test-job"],
        ...argv,
    }, writeStreams);

    expect(writeStreams.stdoutLines).toContain(chalk`{blueBright test-job} {greenBright >} it's  extra`);
    expect(await fs.readFile(`${stateDir}/services-output/test-job/docker.io/alpine:3.21-0.log`, "utf8")).toContain("it's extra");

    const spawnCreates = spawnSpy.mock.calls.map(([cmdArgs]) => cmdArgs).filter((cmdArgs) => cmdArgs[1] === "create");
    expect(spawnCreates).toEqual([expect.arrayContaining(["--env", "EXTRA=it's  extra"])]);

    // job, service, artifacts and cache
    const bashCreates = bashSpy.mock.calls.map(([cmd]) => cmd).filter((cmd) => cmd.startsWith("docker create "));
    expect(bashCreates).toHaveLength(4);
    for (const cmd of bashCreates) expect(cmd).toContain("create '--env' 'EXTRA=it'\"'\"'s  extra' ");
});
