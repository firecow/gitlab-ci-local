import {Shell} from "./shell.js";
import assert, {AssertionError} from "node:assert";
import {WriteStreams} from "./write-streams.js";
import chalk from "chalk-template";

export type GitSchema = "git" | "http" | "https" | "ssh";

export class GitData {

    private static readonly trackedFilesCache = new Map<string, Set<string> | null>();

    public readonly user = {
        GITLAB_USER_LOGIN: "local",
        GITLAB_USER_EMAIL: "local@gitlab.com",
        GITLAB_USER_NAME: "Bob Local",
        GITLAB_USER_ID: "1000",
    };

    public readonly branches = {
        default: "main",
    };

    public readonly remote = {
        schema: "git" as GitSchema,
        port: "22",
        host: "gitlab.com",
        group: "fallback.group",
        project: "fallback.project",
    };

    public readonly commit = {
        REF_NAME: "main",
        SHA: "0000000000000000000000000000000000000000",
        SHORT_SHA: "00000000",
        TIMESTAMP: new Date().toISOString().split(".")[0] + "Z",
    };

    static async init (cwd: string, writeStreams: WriteStreams): Promise<GitData> {
        const gitData = new GitData();
        await Promise.all([
            gitData.initCommitData(cwd, writeStreams),
            gitData.initRemoteData(cwd, writeStreams),
            gitData.initUserData(cwd, writeStreams),
            gitData.initBranchData(cwd, writeStreams),
        ]);
        return gitData;
    }

    private async initCommitData (cwd: string, writeStreams: WriteStreams): Promise<void> {
        try {
            const [refName, sha] = await Promise.all([
                Shell.spawn(["git", "rev-parse", "--abbrev-ref", "HEAD"], cwd),
                Shell.spawn(["git", "rev-parse", "HEAD"], cwd),
            ]);
            this.commit.REF_NAME = refName.stdout.trimEnd();
            this.commit.SHA = sha.stdout.trimEnd();
        } catch (e: any) {
            if (e instanceof AssertionError) {
                writeStreams.stderr(chalk`{yellow ${e.message}}\n`);
                return;
            }
            writeStreams.stderr(chalk`{yellow Using fallback git commit data}\n`);
            writeStreams.stderr(chalk`{yellow   ${e.message}\n}`);
        }
    }

    private async initBranchData (cwd: string, writeStreams: WriteStreams): Promise<void> {
        try {
            const {stdout: gitRemoteDefaultBranch} = await Shell.spawn(["git", "symbolic-ref", "--short", "refs/remotes/origin/HEAD"], cwd);
            this.branches.default = gitRemoteDefaultBranch.replace("origin/", "");
        } catch (e: any) {
            if (e.stderr === "fatal: ref refs/remotes/origin/HEAD is not a symbolic ref") {
                const {stdout: remoteDefaultBranches} = await Shell.spawn(["git", "for-each-ref", "--format=%(refname:lstrip=3)", "refs/remotes/origin/main", "refs/remotes/origin/master"], cwd);
                this.branches.default = remoteDefaultBranches.split("\n").find((branch) => branch === "main" || branch === "master") ?? this.branches.default;
                writeStreams.stderr(chalk`{yellow Unable to retrieve default remote branch, falling back to \`${this.branches.default}\`. The default remote branch can be set via \`git remote set-head origin <default_branch>\`\n}`);
            } else {
                writeStreams.stderr(chalk`{yellow Unable to retrieve default remote branch, falling back to \`${this.branches.default}\`.\n}`);
            }
            writeStreams.stderr(chalk`{yellow   ${e.message}\n}`);
        }
    }

    // null when the branch to compare against does not exist (no remote yet, or not named origin)
    static changedFiles (defaultBranch: string, cwd: string): string[] | null {
        try {
            return Shell.syncSpawn(["git", "diff", "--name-only", defaultBranch], cwd).stdout.split("\n");
        } catch (e) {
            try {
                Shell.syncSpawn(["git", "rev-parse", "--verify", "--quiet", `${defaultBranch}^{commit}`], cwd);
            } catch {
                return null;
            }
            throw e;
        }
    }

    // null outside a git repository, where tracked and untracked files can't be told apart
    static trackedFiles (cwd: string): Set<string> | null {
        let files = this.trackedFilesCache.get(cwd);
        if (files === undefined) {
            try {
                files = new Set(Shell.syncSpawn(["git", "ls-files", "-z"], cwd).stdout.split("\0"));
            } catch {
                files = null;
            }
            this.trackedFilesCache.set(cwd, files);
        }
        return files;
    }

    private async initRemoteData (cwd: string, writeStreams: WriteStreams): Promise<void> {
        try {
            let gitRemoteMatch;
            let gitRemote;
            try {
                // NOTE: For power user that wishes to customize the remote url
                const res = await Shell.spawn(["git", "remote", "get-url", "gcl-origin"], cwd);
                gitRemote = res.stdout;
            } catch {
                const res = await Shell.spawn(["git", "remote", "get-url", "origin"], cwd);
                gitRemote = res.stdout;
            }

            // To simplify the regex. Stripping the trailing `/` or `.git` since they're both optional.
            const normalizedGitRemote = gitRemote
                .replace(/\/$/, "")
                .replace(/\.git$/, "");

            if (normalizedGitRemote.startsWith("http")) {
                gitRemoteMatch = /(?<schema>https?):\/\/(?:([^:]+):([^@]+)@)?(?<host>[^/:]+)(?::(?<port>\d+)?)?\/(?<group>\S+)\/(?<project>\S+)/.exec(normalizedGitRemote);
                assert.ok(gitRemoteMatch?.groups != null, "git remote get-url origin didn't provide valid matches");

                let port = "443";
                if (gitRemoteMatch.groups.schema === "https") {
                    port = gitRemoteMatch.groups.port ?? "443";
                } else if (gitRemoteMatch.groups.schema === "http") {
                    port = gitRemoteMatch.groups.port ?? "80";
                }
                this.remote.host = gitRemoteMatch.groups.host;
                this.remote.group = gitRemoteMatch.groups.group;
                this.remote.project = gitRemoteMatch.groups.project;
                this.remote.schema = gitRemoteMatch.groups.schema as GitSchema;
                this.remote.port = port;
            } else if (normalizedGitRemote.startsWith("ssh://")) {
                gitRemoteMatch = /(?<schema>ssh):\/\/(\w+)@(?<host>[^/:]+)(?::(?<port>\d+)?)?\/(?<group>\S+)\/(?<project>\S+)/.exec(normalizedGitRemote);
                assert.ok(gitRemoteMatch?.groups != null, "git remote get-url origin didn't provide valid matches");

                this.remote.host = gitRemoteMatch.groups.host;
                this.remote.group = gitRemoteMatch.groups.group;
                this.remote.project = gitRemoteMatch.groups.project;
                this.remote.schema = gitRemoteMatch.groups.schema as GitSchema;
                this.remote.port = gitRemoteMatch.groups.port ?? "22";
            } else {
                gitRemoteMatch = /(?<username>\S+)@(?<host>[^:]+):(?<group>\S+)\/(?<project>\S+)/.exec(normalizedGitRemote); // regexr.com/7vjoq
                assert.ok(gitRemoteMatch?.groups != null, "git remote get-url origin didn't provide valid matches");

                const {stdout} = await Shell.spawn(["ssh", "-G", `${gitRemoteMatch.groups.username}@${gitRemoteMatch.groups.host}`]);
                const port = stdout.split("\n").find((line) => line.startsWith("port "))!.split(" ")[1];
                this.remote.host = gitRemoteMatch.groups.host;
                this.remote.group = gitRemoteMatch.groups.group;
                this.remote.project = gitRemoteMatch.groups.project;
                this.remote.schema = "git";
                this.remote.port = port;
            }
        } catch (e: any) {
            if (e instanceof AssertionError) {
                writeStreams.stderr(chalk`{yellow ${e.message}}\n`);
                return;
            }
            writeStreams.stderr(chalk`{yellow Using fallback git remote data}\n`);
            writeStreams.stderr(chalk`{yellow   ${e.message}\n}`);
        }
    }

    async initUserData (cwd: string, writeStreams: WriteStreams): Promise<void> {
        try {
            const {stdout} = await Shell.spawn(["git", "config", "user.name"], cwd);
            this.user.GITLAB_USER_NAME = stdout.trimEnd();
        } catch (e: any) {
            writeStreams.stderr(chalk`{yellow Using fallback git user.name}\n`);
            writeStreams.stderr(chalk`{yellow   ${e.message}\n}`);
        }

        try {
            const {stdout} = await Shell.spawn(["git", "config", "user.email"], cwd);
            const email = stdout.trimEnd();
            this.user.GITLAB_USER_EMAIL = email;
            this.user.GITLAB_USER_LOGIN = email.replace(/@.*/, "");
        } catch (e: any) {
            writeStreams.stderr(chalk`{yellow Using fallback git user.email}\n`);
            writeStreams.stderr(chalk`{yellow   ${e.message}\n}`);
        }

        if (process.platform === "win32") {
            // GITLAB_USER_ID is a Unix UID concept; keep default on Windows
            return;
        }
        try {
            const {stdout} = await Shell.spawn(["id", "-u"], cwd);
            this.user.GITLAB_USER_ID = stdout.trimEnd();
        } catch (e: any) {
            writeStreams.stderr(chalk`{yellow Using fallback linux user id}\n`);
            writeStreams.stderr(chalk`{yellow   ${e.message}\n}`);
        }
    }
}
