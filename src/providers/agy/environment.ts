import * as vscode from "vscode";
import { string } from "../../shared";

export function agyExtension() {
  return vscode.extensions.getExtension("google.google-antigravity") ?? vscode.extensions.getExtension("google.antigravity");
}

export function isAgyIde(): boolean {
  return /antigravity/i.test(vscode.env.appName) || /antigravity/i.test(process.execPath);
}

export function isAgyProcess(name: string): boolean {
  return name === "agy" || name.startsWith("agy-") || name.startsWith("agy.") || name.startsWith("language_server");
}

export function agyVersion(): string {
  const hostVersion = /antigravity/i.test(vscode.env.appName) ? vscode.version : undefined;
  const installed = string(agyExtension()?.packageJSON?.version);
  return [hostVersion, installed].find((value) => value && /^2\.\d+\.\d+$/.test(value)) ?? "2.40.0";
}
