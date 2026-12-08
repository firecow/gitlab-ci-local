import {Job} from "./job.js";
import {findMatchingNeed, matrixSelectorMatches} from "./parallel.js";

export class Producers {

    static init (jobs: ReadonlyArray<Job>, stages: readonly string[], job: Job) {
        const producerSet: Set<string> = new Set();

        if (job.needs && job.needs.length === 0) return [];
        if (!job.needs && !job.dependencies) {
            const currentStageIndex = stages.indexOf(job.stage);
            for (const j of jobs.filter(candidate => stages.indexOf(candidate.stage) < currentStageIndex)) producerSet.add(j.name);
        }
        (job.dependencies ?? []).forEach(dependency => {
            const foundInNeeds = (job.needs ?? []).some(n => n.job === dependency);
            if (foundInNeeds) return;
            producerSet.add(dependency);
        });
        (job.needs ?? []).forEach(need => {
            if (!need.artifacts) return;
            if (need.pipeline) return;
            if (need.project) return;
            producerSet.add(need.job);
        });

        const producers: Job[] = [];

        for (const potential of jobs) {
            if (potential.artifacts == null) continue;
            if (potential.when === "never") continue;
            if (!producerSet.has(potential.name) && !producerSet.has(potential.baseName)) continue;

            const matchedNeed = findMatchingNeed(job.needs, potential.name, potential.baseName);
            if (matchedNeed?.parallel?.matrix && !matrixSelectorMatches(potential.matrixVariables, matchedNeed.parallel.matrix)) continue;

            producers.push(potential);
        }
        return producers.map(producer => {
            return {name: producer.name, dotenv: producer?.artifacts?.reports?.dotenv ?? null};
        });
    }

}
