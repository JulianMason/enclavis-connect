import AppKit
import Foundation

struct Observation: Encodable {
    let targetBundleIdentifier: String?
    let targetPath: String
    let targetPid: Int32?
    let targetActive: Bool
    let targetHidden: Bool
    let frontmostBundleIdentifier: String?
    let frontmostName: String?
    let frontmostPath: String?
    let frontmostPid: Int32?
    let isTargetFrontmost: Bool
    let windowTitle: String?
}

let appPath = CommandLine.arguments.dropFirst().first ?? ""
let mode = CommandLine.arguments.dropFirst(2).first ?? "inspect"
let targetURL = URL(fileURLWithPath: appPath).resolvingSymlinksInPath().standardizedFileURL
let targetPath = targetURL.path

func matchingApplication() -> NSRunningApplication? {
    NSWorkspace.shared.runningApplications.first { application in
        application.bundleURL?.resolvingSymlinksInPath().standardizedFileURL.path == targetPath
    }
}

if mode == "activate" {
    let configuration = NSWorkspace.OpenConfiguration()
    configuration.activates = true
    configuration.createsNewApplicationInstance = false
    configuration.allowsRunningApplicationSubstitution = false
    configuration.promptsUserIfNeeded = false
    var activationFinished = false
    NSWorkspace.shared.openApplication(at: targetURL, configuration: configuration) { application, _ in
        if let application { _ = application.activate(options: [.activateAllWindows]) }
        activationFinished = true
    }
    let deadline = Date().addingTimeInterval(1.0)
    while !activationFinished && Date() < deadline { RunLoop.current.run(until: Date().addingTimeInterval(0.02)) }
    if let application = matchingApplication() { _ = application.activate(options: [.activateAllWindows]) }
    RunLoop.current.run(until: Date().addingTimeInterval(0.2))
}

let target = matchingApplication()
let frontmost = NSWorkspace.shared.frontmostApplication
let isTargetFrontmost = target != nil && frontmost?.processIdentifier == target?.processIdentifier && target?.isActive == true
let observation = Observation(
    targetBundleIdentifier: target?.bundleIdentifier,
    targetPath: targetPath,
    targetPid: target?.processIdentifier,
    targetActive: target?.isActive ?? false,
    targetHidden: target?.isHidden ?? false,
    frontmostBundleIdentifier: frontmost?.bundleIdentifier,
    frontmostName: frontmost?.localizedName,
    frontmostPath: frontmost?.bundleURL?.resolvingSymlinksInPath().standardizedFileURL.path,
    frontmostPid: frontmost?.processIdentifier,
    isTargetFrontmost: isTargetFrontmost,
    windowTitle: target?.localizedName
)
let encoder = JSONEncoder()
encoder.keyEncodingStrategy = .convertToSnakeCase
FileHandle.standardOutput.write((try! encoder.encode(observation)) + Data([10]))
