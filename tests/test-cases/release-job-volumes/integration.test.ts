import {execa} from "execa";
import fs from "fs-extra";
import {WriteStreamsMock} from "../../../src/write-streams.js";
import {Executor} from "../../../src/executor.js";
import type {Job} from "../../../src/job.js";
import {handler} from "../../../src/handler.js";
import {initSpawnSpy} from "../../mocks/utils.mock.js";
import {WhenStatics} from "../../mocks/when-statics.js";

beforeAll(() => {
    initSpawnSpy(WhenStatics.all);
});

let containerExe: string | null = null;
let jobs: Job[] = [];

async function probeContainerExecutable (candidates: string[] = ["docker", "podman"]): Promise<string> {
    const [candidate, ...rest] = candidates;
    if (candidate == null) throw new Error("docker or podman is required");
    try {
        await execa(candidate, ["version"]);
        return candidate;
    } catch {
        return probeContainerExecutable(rest);
    }
}

async function removeStaleProduceResources (exe: string) {
    const {stdout} = await execa(exe, ["volume", "ls", "--format", "{{.Name}}"]);
    const stale = stdout.split("\n").map(line => line.trim()).filter(name => name.startsWith("gcl-produce-"));
    if (stale.length === 0) return;
    const filters = stale.flatMap(volume => ["--filter", `volume=${volume}`]);
    const {stdout: containers} = await execa(exe, ["ps", "-aq", ...filters]);
    const ids = containers.split("\n").map(line => line.trim()).filter(id => id !== "");
    if (ids.length > 0) await execa(exe, ["rm", "-vf", ...ids]);
    await execa(exe, ["volume", "rm", ...stale]);
}

afterAll(async () => {
    if (containerExe != null) await removeStaleProduceResources(containerExe);
});

test("job volumes are released after artifacts are exported by default", async () => {
    const exe = await probeContainerExecutable();
    containerExe = exe;
    await removeStaleProduceResources(exe);
    jobs = [];
    await run(exe, ".gitlab-ci-local-release-job-volumes-default", {});
    expect(Executor.getFailed(jobs).map(job => job.name)).toEqual(["check-volumes-present"]);
});

test("--no-cleanup keeps job volumes for inspection", async () => {
    const exe = await probeContainerExecutable();
    containerExe = exe;
    await removeStaleProduceResources(exe);
    jobs = [];
    await run(exe, ".gitlab-ci-local-release-job-volumes-no-cleanup", {cleanup: false});
    expect(Executor.getFailed(jobs).map(job => job.name)).toEqual(["check-volumes-gone"]);
});

async function run (exe: string, stateDir: string, extra: {cleanup?: boolean}) {
    const cwd = "tests/test-cases/release-job-volumes";
    await fs.promises.rm(`${cwd}/${stateDir}`, {recursive: true, force: true});
    const writeStreams = new WriteStreamsMock();
    await handler({
        cwd,
        containerExecutable: exe,
        variable: [`CONTAINER_EXE=${exe}`],
        artifactsToSource: false,
        noColor: true,
        stateDir,
        ...extra,
    }, writeStreams, jobs);

    const artifact = `${cwd}/${stateDir}/artifacts/produce/out.txt`;
    expect(fs.readFileSync(artifact, "utf8")).toContain("hello");
}
