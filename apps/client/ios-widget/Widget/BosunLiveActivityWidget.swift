import ActivityKit
import SwiftUI
import WidgetKit

struct BosunLiveActivityWidget: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: BosunActivityAttributes.self) { context in
            let presentation = presentation(for: context)
            ActivityStatus(presentation: presentation, stale: context.isStale)
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
                .widgetURL(presentation?.reviewURL ?? BosunWidgetLinks.threads)
        } dynamicIsland: { context in
            let presentation = presentation(for: context)
            return DynamicIsland {
                DynamicIslandExpandedRegion(.bottom) {
                    ActivityStatus(presentation: presentation, stale: context.isStale)
                        .padding(.horizontal, 8)
                }
            } compactLeading: {
                Text("Bosun").font(.caption2.weight(.semibold))
            } compactTrailing: {
                if let counts = presentation?.counts, counts.active {
                    ViewThatFits(in: .horizontal) {
                        Text(compactCount(counts, partial: presentation?.partial == true)).fixedSize()
                        Text(shortCount(counts.running + counts.waiting, partial: presentation?.partial == true))
                    }
                    .font(.caption2.weight(.semibold))
                    .monospacedDigit()
                    .accessibilityLabel(phrases(counts, partial: presentation?.partial == true).joined(separator: ", "))
                } else {
                    Text("·").accessibilityHidden(true)
                }
            } minimal: {
                if let counts = presentation?.counts, counts.active {
                    Text(shortCount(counts.running + counts.waiting, partial: presentation?.partial == true))
                        .font(.caption2.weight(.semibold))
                        .monospacedDigit()
                        .accessibilityLabel(phrases(counts, partial: presentation?.partial == true).joined(separator: ", "))
                } else {
                    Text("B").font(.caption2.weight(.semibold)).accessibilityLabel("Bosun")
                }
            }
            .widgetURL(presentation?.reviewURL ?? BosunWidgetLinks.threads)
        }
    }

    private func presentation(for context: ActivityViewContext<BosunActivityAttributes>) -> ActivityPresentation? {
        ActivityPresentation.read(sealed: context.state.sealed, isStale: context.isStale)
    }
}

private struct ActivityStatus: View {
    let presentation: ActivityPresentation?
    let stale: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text("Bosun").font(.subheadline.weight(.semibold))
            if let counts = presentation?.counts {
                if counts.active {
                    ViewThatFits(in: .horizontal) {
                        Text(phrases(counts, partial: presentation?.partial == true).joined(separator: " · ")).fixedSize()
                        VStack(alignment: .leading, spacing: 4) {
                            ForEach(phrases(counts, partial: presentation?.partial == true), id: \.self) { Text($0) }
                        }
                    }
                    .monospacedDigit()
                } else if presentation?.partial == true {
                    Text("Open Bosun for activity")
                } else {
                    Text("No active tasks")
                }
            } else if stale {
                Text("Activity out of date")
            } else {
                Text("Open Bosun for activity")
            }
        }
        .font(.subheadline)
        .foregroundStyle(.primary)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}

private func phrases(_ counts: ActivityCounts, partial: Bool) -> [String] {
    let suffix = partial ? "+" : ""
    var result: [String] = []
    if counts.running > 0 { result.append("\(counts.running.formatted())\(suffix) running") }
    if counts.waiting > counts.approvals { result.append("\((counts.waiting - counts.approvals).formatted())\(suffix) waiting") }
    if counts.approvals > 0 { result.append("\(counts.approvals.formatted())\(suffix) to approve") }
    return result
}

private func shortCount(_ count: Int, partial: Bool = false) -> String {
    count > 99 ? "99+" : String(count) + (partial ? "+" : "")
}

private func compactCount(_ counts: ActivityCounts, partial: Bool) -> String {
    if counts.approvals == 0 { return shortCount(counts.running + counts.waiting, partial: partial) }
    let active = shortCount(counts.running + counts.waiting - counts.approvals, partial: partial)
    let approval = shortCount(counts.approvals, partial: partial) + "!"
    return active == "0" ? approval : "\(active) · \(approval)"
}

@main
struct BosunWidgetBundle: WidgetBundle {
    var body: some Widget { BosunLiveActivityWidget() }
}
