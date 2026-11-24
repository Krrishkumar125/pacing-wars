/**
 * Small typed client for the Flagsmith admin REST API (the same API the
 * dashboard uses). Only the calls this project needs: organisations, projects,
 * features, multivariate options, warehouse connections, metrics and
 * experiments. Every create is "find by name, else create", so the bootstrap
 * script can be re-run safely.
 */

export interface AdminApiOptions {
  /** e.g. http://localhost:8000/api/v1/ */
  apiUrl: string;
  /** Admin API token (Organisation API key or a user token). Never logged. */
  token: string;
  fetchImpl?: typeof fetch;
}

export class FlagsmithAdminError extends Error {
  constructor(
    readonly method: string,
    readonly path: string,
    readonly status: number,
    readonly body: string,
  ) {
    super(`Flagsmith admin API ${method} ${path} failed with ${status}: ${body.slice(0, 300)}`);
    this.name = 'FlagsmithAdminError';
  }
}

export interface Named {
  id: number;
  name: string;
}
export interface Environment extends Named {
  api_key: string;
}
export interface Feature extends Named {
  type: string;
  multivariate_options: MvOption[];
}
export interface MvOption {
  id: number;
  key: string | null;
  string_value: string | null;
}
export interface Metric extends Named {
  aggregation: 'occurrence' | 'count' | 'sum' | 'mean';
  direction: 'up' | 'down' | 'informational';
  definition: { version: 1; event: string };
}
export interface Experiment extends Named {
  feature: number;
  status: 'created' | 'running' | 'paused' | 'completed';
  started_at: string | null;
  ended_at: string | null;
  rollout_decision: 'control' | 'variant' | 'disable' | null;
}

type Paged<T> = T[] | { results: T[] };
const rows = <T>(p: Paged<T>): T[] => (Array.isArray(p) ? p : p.results);

export class FlagsmithAdminApi {
  private readonly base: string;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly opts: AdminApiOptions) {
    this.base = opts.apiUrl.endsWith('/') ? opts.apiUrl : `${opts.apiUrl}/`;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.fetchImpl(new URL(path, this.base), {
      method,
      headers: {
        Authorization: this.opts.token.startsWith('Api-Key ') ? this.opts.token : `Token ${this.opts.token}`,
        'Content-Type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) throw new FlagsmithAdminError(method, path, res.status, text);
    return (text ? JSON.parse(text) : undefined) as T;
  }

  async ensureOrganisation(name: string): Promise<Named> {
    const found = rows(await this.request<Paged<Named>>('GET', 'organisations/')).find((o) => o.name === name);
    return found ?? this.request<Named>('POST', 'organisations/', { name });
  }

  async ensureProject(organisation: number, name: string): Promise<Named> {
    const found = rows(await this.request<Paged<Named>>('GET', `projects/?organisation=${organisation}`)).find(
      (p) => p.name === name,
    );
    return found ?? this.request<Named>('POST', 'projects/', { name, organisation });
  }

  async ensureEnvironment(project: number, name: string): Promise<Environment> {
    const found = rows(await this.request<Paged<Environment>>('GET', `environments/?project=${project}`)).find(
      (e) => e.name === name,
    );
    return found ?? this.request<Environment>('POST', 'environments/', { name, project });
  }

  async createServerKey(environmentKey: string, name: string): Promise<string> {
    const created = await this.request<{ key: string }>('POST', `environments/${environmentKey}/api-keys/`, { name });
    return created.key;
  }

  async findFeature(project: number, name: string): Promise<Feature | undefined> {
    const list = rows(
      await this.request<Paged<Feature>>('GET', `projects/${project}/features/?search=${encodeURIComponent(name)}`),
    );
    return list.find((f) => f.name === name);
  }

  async ensureFeature(
    project: number,
    input: {
      name: string;
      type: 'STANDARD' | 'MULTIVARIATE';
      initial_value?: string;
      default_enabled: boolean;
      description: string;
    },
  ): Promise<Feature> {
    const found = await this.findFeature(project, input.name);
    if (found) return found;
    await this.request('POST', `projects/${project}/features/`, input);
    const created = await this.findFeature(project, input.name);
    if (!created) throw new Error(`feature ${input.name} not found after create`);
    return created;
  }

  /** Adds a labelled variation. Exposures are attributed by label, so the key is required. */
  async ensureMvOption(
    project: number,
    feature: number,
    input: { key: string; value: string; defaultPercentage: number },
  ): Promise<MvOption> {
    const path = `projects/${project}/features/${feature}/mv-options/`;
    const found = rows(await this.request<Paged<MvOption>>('GET', path)).find((o) => o.key === input.key);
    return (
      found ??
      this.request<MvOption>('POST', path, {
        feature,
        key: input.key,
        type: 'unicode',
        string_value: input.value,
        default_percentage_allocation: input.defaultPercentage,
      })
    );
  }

  /**
   * Experimentation needs a warehouse. On self-hosted OSS the "Flagsmith database"
   * option is a PostgreSQL warehouse whose config is {source: "flagsmith_database"}:
   * events are stored in the Postgres that Flagsmith already runs on.
   * If a connection exists with another config, it is switched over.
   */
  async ensureFlagsmithWarehouse(environmentKey: string): Promise<{ id: number; status: string; config: unknown }> {
    const path = `environments/${environmentKey}/warehouse-connections/`;
    const body = { warehouse_type: 'postgres', config: { source: 'flagsmith_database' } };
    const existing = rows(await this.request<Paged<{ id: number; status: string; config: unknown }>>('GET', path))[0];
    if (!existing) return this.request('POST', path, body);
    const cfg = existing.config as { source?: string } | null;
    if (cfg?.source === 'flagsmith_database') return existing;
    return this.request('PATCH', `${path}${existing.id}/`, body);
  }

  async ensureMetric(
    environmentKey: string,
    input: {
      name: string;
      description: string;
      aggregation: Metric['aggregation'];
      direction: Metric['direction'];
      event: string;
    },
  ): Promise<Metric> {
    const path = `environments/${environmentKey}/experiment-metrics/`;
    const found = rows(await this.request<Paged<Metric>>('GET', path)).find((m) => m.name === input.name);
    return (
      found ??
      this.request<Metric>('POST', path, {
        name: input.name,
        description: input.description,
        aggregation: input.aggregation,
        direction: input.direction,
        definition: { version: 1, event: input.event },
      })
    );
  }

  async listExperiments(environmentKey: string): Promise<Experiment[]> {
    return rows(await this.request<Paged<Experiment>>('GET', `environments/${environmentKey}/experiments/`));
  }

  async createExperiment(environmentKey: string, body: unknown): Promise<Experiment> {
    return this.request('POST', `environments/${environmentKey}/experiments/`, body);
  }

  async experimentAction(
    environmentKey: string,
    id: number,
    action: 'start' | 'pause' | 'complete',
    body?: unknown,
  ): Promise<Experiment> {
    return this.request('POST', `environments/${environmentKey}/experiments/${id}/${action}/`, body ?? {});
  }

  async refresh(environmentKey: string, id: number, what: 'exposures' | 'results'): Promise<void> {
    await this.request('POST', `environments/${environmentKey}/experiments/${id}/${what}/refresh/`);
  }

  async getResults(environmentKey: string, id: number): Promise<unknown> {
    return this.request('GET', `environments/${environmentKey}/experiments/${id}/results/`);
  }

  /** Turn a flag on or off in one environment (the environment default, not an override). */
  async setFlagEnabled(environmentKey: string, featureName: string, enabled: boolean): Promise<boolean> {
    const states = rows(
      await this.request<
        Paged<{ id: number; enabled: boolean; feature: number; identity: unknown; feature_segment: unknown }>
      >('GET', `environments/${environmentKey}/featurestates/?feature_name=${encodeURIComponent(featureName)}`),
    ).filter((x) => x.identity == null && x.feature_segment == null);
    if (states.length !== 1)
      throw new Error(`expected one environment state for ${featureName}, found ${states.length}`);
    const updated = await this.request<{ enabled: boolean }>(
      'PATCH',
      `environments/${environmentKey}/featurestates/${states[0]!.id}/`,
      { enabled },
    );
    return updated.enabled;
  }

  async getExposures(environmentKey: string, id: number): Promise<unknown> {
    return this.request('GET', `environments/${environmentKey}/experiments/${id}/exposures/`);
  }
}
