import type { AppConfig } from "./config.ts";
import { CaseService } from "./case-service.ts";
import { discoverCapabilities } from "./capabilities.ts";

/** Read-only inventory of this workbench and the installed capability catalog. */
export class AssetsService {
    constructor(private readonly config: AppConfig, private readonly cases: CaseService) {}
    async getSummary() {
        const projects = this.cases.listCases();
        return { counts: { projects: projects.length, artifacts: projects.reduce((n,p) => n + p.artifactCount, 0), capabilities: discoverCapabilities(this.config.capabilityDir).length } };
    }
    async getProjects() { return { items: this.cases.listCases() }; }
    async getResults() { return { items: this.cases.listCases().map(p => ({ caseId: p.caseId, goal: p.goal, readOnly: p.readOnly, artifacts: this.cases.getCaseDetail(p.caseId).artifacts })) }; }
    dispose(): void {}
}
