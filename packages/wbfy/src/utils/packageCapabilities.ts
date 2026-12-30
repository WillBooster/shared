import type { PackageConfig } from '../packageConfig.js';

export function usesNextConfig(config: PackageConfig): boolean {
  return config.depending.next || config.depending.blitz;
}

export function doesContainJsOrTs(config: PackageConfig): boolean {
  return (
    config.doesContainJavaScript ||
    config.doesContainJavaScriptInPackages ||
    config.doesContainTypeScript ||
    config.doesContainTypeScriptInPackages
  );
}

export function doesContainJava(config: PackageConfig): boolean {
  return config.doesContainJava || config.doesContainJavaInPackages;
}
