import * as fs from "node:fs";
import * as path from "node:path";

export type ReportStyle = "concise" | "detailed";
export type ThinkingLevelPref = "off" | "low" | "medium" | "high";
const THINKING_LEVELS = new Set<ThinkingLevelPref>(["off", "low", "medium", "high"]);
export interface UserPreferences { userName: string; defaultModel: string; reportStyle: ReportStyle; autoOpenDrawer: boolean; thinkingLevel: ThinkingLevelPref }
export const DEFAULT_PREFERENCES: UserPreferences = { userName: "", defaultModel: "", reportStyle: "concise", autoOpenDrawer: true, thinkingLevel: "off" };
export interface PersistedSettings { preferences: UserPreferences }
export class SettingsService {
    readonly settingsFilePath: string;
    private stored: Record<string, any> = {};
    private preferences: UserPreferences;
    constructor(workbenchRoot: string) {
        fs.mkdirSync(workbenchRoot, { recursive: true });
        this.settingsFilePath = path.join(workbenchRoot, "_settings.json");
        if (fs.existsSync(this.settingsFilePath)) this.stored = JSON.parse(fs.readFileSync(this.settingsFilePath, "utf8").replace(/^\uFEFF/, ""));
        this.preferences = this.sanitize(this.stored.preferences, DEFAULT_PREFERENCES);
    }
    private sanitize(raw: Partial<UserPreferences> | undefined, base: UserPreferences): UserPreferences {
        return { userName: typeof raw?.userName === "string" ? raw.userName.trim().slice(0, 24) : base.userName,
            defaultModel: typeof raw?.defaultModel === "string" ? raw.defaultModel.trim().slice(0, 120) : base.defaultModel,
            reportStyle: raw?.reportStyle === "concise" || raw?.reportStyle === "detailed" ? raw.reportStyle : base.reportStyle,
            autoOpenDrawer: typeof raw?.autoOpenDrawer === "boolean" ? raw.autoOpenDrawer : base.autoOpenDrawer,
            thinkingLevel: THINKING_LEVELS.has(raw?.thinkingLevel as ThinkingLevelPref) ? (raw!.thinkingLevel as ThinkingLevelPref) : base.thinkingLevel };
    }
    getSettings(): PersistedSettings { return { preferences: { ...this.preferences } }; }
    updateSettings(patch: { preferences?: Partial<UserPreferences> }): PersistedSettings {
        this.preferences = this.sanitize(patch.preferences, this.preferences);
        // Preserve fields added by another writer, including unapplied legacy rules.
        if (fs.existsSync(this.settingsFilePath)) this.stored = JSON.parse(fs.readFileSync(this.settingsFilePath, "utf8"));
        this.stored = { ...this.stored, preferences: this.preferences };
        fs.writeFileSync(this.settingsFilePath, JSON.stringify(this.stored, null, 2), "utf8");
        return this.getSettings();
    }
}
