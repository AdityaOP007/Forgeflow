import {
  validateHelmArgs,
  validateKubectlArgs,
  type K8sExecOptions,
  type K8sExecResult,
  type K8sRunner,
} from '../../src/k8s/exec.js';

export interface RecordedK8sCall {
  tool: 'kubectl' | 'helm';
  args: string[];
  stdin?: string;
  /** Namespace the call was bound to (as RealK8sRunner adds --namespace). */
  namespace: string;
}

export type ScriptedK8sHandler = (
  args: string[],
  opts?: K8sExecOptions,
  namespace?: string
) => K8sExecResult | Promise<K8sExecResult>;

export const DEFAULT_FAKE_NAMESPACE = 'forgeflow-dev';

export class FakeK8sRunner implements K8sRunner {
  readonly calls: RecordedK8sCall[] = [];
  private kubectlHandlers: ScriptedK8sHandler[] = [];
  private helmHandlers: ScriptedK8sHandler[] = [];
  private defaultKubectl: ScriptedK8sHandler = () => ({ stdout: '', stderr: '' });
  private defaultHelm: ScriptedK8sHandler = () => ({ stdout: '', stderr: '' });

  onKubectl(handler: ScriptedK8sHandler): this {
    this.kubectlHandlers.push(handler);
    return this;
  }

  onHelm(handler: ScriptedK8sHandler): this {
    this.helmHandlers.push(handler);
    return this;
  }

  setDefaultKubectl(handler: ScriptedK8sHandler): this {
    this.defaultKubectl = handler;
    return this;
  }

  setDefaultHelm(handler: ScriptedK8sHandler): this {
    this.defaultHelm = handler;
    return this;
  }

  async kubectl(args: string[], opts: K8sExecOptions = {}): Promise<K8sExecResult> {
    return this.kubectlIn(DEFAULT_FAKE_NAMESPACE, args, opts);
  }

  async helm(args: string[], opts: K8sExecOptions = {}): Promise<K8sExecResult> {
    return this.helmIn(DEFAULT_FAKE_NAMESPACE, args, opts);
  }

  async kubectlIn(
    namespace: string,
    args: string[],
    opts: K8sExecOptions = {}
  ): Promise<K8sExecResult> {
    validateKubectlArgs(args);
    this.calls.push({ tool: 'kubectl', args: [...args], stdin: opts.stdin, namespace });
    const handler = this.kubectlHandlers.shift() ?? this.defaultKubectl;
    return handler(args, opts, namespace);
  }

  async helmIn(
    namespace: string,
    args: string[],
    opts: K8sExecOptions = {}
  ): Promise<K8sExecResult> {
    validateHelmArgs(args);
    this.calls.push({ tool: 'helm', args: [...args], stdin: opts.stdin, namespace });
    const handler = this.helmHandlers.shift() ?? this.defaultHelm;
    return handler(args, opts, namespace);
  }

  /** A runner view bound to `namespace`, recording into the same call list. */
  forNamespace(namespace: string): K8sRunner {
    return {
      kubectl: (args, opts) => this.kubectlIn(namespace, args, opts),
      helm: (args, opts) => this.helmIn(namespace, args, opts),
    };
  }
}
