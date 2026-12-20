// The whole queue job. Identifiers only, so Redis never holds source code.
export interface SecretScanJob {
    repositoryId: number;
    number: number;
    headSha: string;
}
