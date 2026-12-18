/**
 * Undo what a scenario created. Steps run in reverse order of registration, every step runs even
 * when an earlier one fails, and the failures are reported together. Scenarios call `run()` in
 * `after` or `finally`, so a failed assertion still cleans up.
 */
export class Cleanup {
    #steps: { description: string; fn: () => Promise<void> | void }[] = [];

    add(description: string, fn: () => Promise<void> | void): void {
        this.#steps.push({ description, fn });
    }

    get pending(): number {
        return this.#steps.length;
    }

    async run(): Promise<string[]> {
        const failures: string[] = [];
        while (this.#steps.length > 0) {
            const step = this.#steps.pop()!;
            try {
                await step.fn();
            } catch (e) {
                failures.push(`${step.description}: ${e instanceof Error ? e.message : String(e)}`);
            }
        }
        return failures;
    }

    /** Run all steps and throw one error that lists every failure. */
    async runOrThrow(): Promise<void> {
        const failures = await this.run();
        if (failures.length > 0) throw new Error(`cleanup failed for ${failures.length} step(s):\n  ${failures.join('\n  ')}`);
    }
}
