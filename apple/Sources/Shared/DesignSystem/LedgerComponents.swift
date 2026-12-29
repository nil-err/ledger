import SwiftUI

public enum LedgerBadgeTone: Sendable {
  case brand
  case success
  case refund
  case asset
  case warning
  case warningSolid
  case danger
  case info
  case neutral

  public var foreground: Color {
    switch self {
    case .brand: return DesignTokens.brand
    case .success: return DesignTokens.success
    case .refund: return DesignTokens.Domain.refund
    case .asset: return DesignTokens.Domain.asset
    case .warning: return DesignTokens.warning
    case .warningSolid: return DesignTokens.warningBadgeFg
    case .danger: return DesignTokens.danger
    case .info: return DesignTokens.info
    case .neutral: return DesignTokens.textSecondary
    }
  }

  public var background: Color {
    switch self {
    case .brand: return DesignTokens.brandSoft
    case .success: return DesignTokens.successSoft
    case .refund: return DesignTokens.Domain.refundSoft
    case .asset: return DesignTokens.Domain.assetSoft
    case .warning: return DesignTokens.warningSoft
    case .warningSolid: return DesignTokens.warningBadgeBg
    case .danger: return DesignTokens.dangerSoft
    case .info: return DesignTokens.infoSoft
    case .neutral: return DesignTokens.bgSubtle
    }
  }
}

public struct LedgerBadge: View {
  public let text: String
  public let tone: LedgerBadgeTone
  public let monospaced: Bool

  public init(_ text: String, tone: LedgerBadgeTone = .neutral, monospaced: Bool = false) {
    self.text = text
    self.tone = tone
    self.monospaced = monospaced
  }

  public var body: some View {
    Group {
      if monospaced {
        Text(text).font(LedgerFont.microBadge.monospacedDigit())
      } else {
        Text(text).font(LedgerFont.microBadge)
      }
    }
    .foregroundStyle(tone.foreground)
    .padding(.horizontal, 8)
    .padding(.vertical, 3)
    .background(tone.background, in: Capsule())
  }
}

public struct LedgerCard<Content: View>: View {
  public let topAccent: Color?
  public let padding: CGFloat
  public let interactive: Bool
  @ViewBuilder public let content: () -> Content

  @State private var isHovered = false

  public init(
    topAccent: Color? = nil,
    padding: CGFloat? = nil,
    interactive: Bool = false,
    @ViewBuilder content: @escaping () -> Content
  ) {
    self.topAccent = topAccent
    #if os(iOS)
    self.padding = padding ?? DesignTokens.Spacing.md
    #else
    self.padding = padding ?? DesignTokens.Spacing.lg
    #endif
    self.interactive = interactive
    self.content = content
  }

  public var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      if let topAccent {
        Rectangle()
          .fill(topAccent)
          .frame(height: 3)
      }
      content()
        .padding(padding)
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(
      DesignTokens.bgSurface,
      in: RoundedRectangle(cornerRadius: DesignTokens.Radius.card, style: .continuous)
    )
    .clipShape(RoundedRectangle(cornerRadius: DesignTokens.Radius.card, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: DesignTokens.Radius.card, style: .continuous)
        .strokeBorder(
          interactive && isHovered ? DesignTokens.borderStrong : DesignTokens.borderSubtle,
          lineWidth: 1
        )
    )
    .onHover { hovering in
      if interactive {
        isHovered = hovering
      }
    }
  }
}

public struct LedgerMetricCard: View {
  public let title: String
  public let value: String
  public let subtitle: String
  public let valueColor: Color
  public let topAccent: Color?
  public let isHero: Bool

  public init(
    title: String,
    value: String,
    subtitle: String,
    valueColor: Color = DesignTokens.textPrimary,
    topAccent: Color? = nil,
    isHero: Bool = false
  ) {
    self.title = title
    self.value = value
    self.subtitle = subtitle
    self.valueColor = valueColor
    self.topAccent = topAccent
    self.isHero = isHero
  }

  public var body: some View {
    LedgerCard(topAccent: topAccent) {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.xs) {
        Text(title)
          .font(LedgerFont.secondary)
          .foregroundStyle(DesignTokens.textSecondary)
          .lineLimit(1)
        Text(value)
          .font(isHero ? LedgerFont.heroAmount : LedgerFont.metricAmount)
          .foregroundStyle(valueColor)
          .monospacedDigit()
          .lineLimit(1)
          .minimumScaleFactor(0.75)
        Text(subtitle)
          .font(LedgerFont.monoMeta)
          .foregroundStyle(DesignTokens.textTertiary)
          .lineLimit(2)
      }
    }
  }
}

public enum LedgerBannerTone: Sendable {
  case info
  case warning
  case danger
  case success

  public var accent: Color {
    switch self {
    case .info: return DesignTokens.info
    case .warning: return DesignTokens.warning
    case .danger: return DesignTokens.danger
    case .success: return DesignTokens.success
    }
  }

  public var background: Color {
    switch self {
    case .info: return DesignTokens.infoSoft
    case .warning: return DesignTokens.warningSoft
    case .danger: return DesignTokens.dangerSoft
    case .success: return DesignTokens.successSoft
    }
  }
}

public struct LedgerBanner: View {
  public let tone: LedgerBannerTone
  public let icon: String
  public let title: String
  public let detail: String?
  public let actionTitle: String?
  public let action: (() -> Void)?

  public init(
    tone: LedgerBannerTone,
    icon: String,
    title: String,
    detail: String? = nil,
    actionTitle: String? = nil,
    action: (() -> Void)? = nil
  ) {
    self.tone = tone
    self.icon = icon
    self.title = title
    self.detail = detail
    self.actionTitle = actionTitle
    self.action = action
  }

  public var body: some View {
    HStack(alignment: .center, spacing: DesignTokens.Spacing.md) {
      RoundedRectangle(cornerRadius: 2, style: .continuous)
        .fill(tone.accent)
        .frame(width: 4)
        .padding(.vertical, 2)

      Image(systemName: icon)
        .font(.subheadline.weight(.semibold))
        .foregroundStyle(tone.accent)

      VStack(alignment: .leading, spacing: 2) {
        Text(title)
          .font(LedgerFont.rowTitle)
          .foregroundStyle(DesignTokens.textPrimary)
        if let detail, !detail.isEmpty {
          Text(detail)
            .font(LedgerFont.secondary)
            .foregroundStyle(DesignTokens.textSecondary)
        }
      }

      Spacer(minLength: DesignTokens.Spacing.sm)

      if let actionTitle, let action {
        Button(actionTitle, action: action)
          .font(LedgerFont.secondary.weight(.semibold))
          .foregroundStyle(tone.accent)
          .buttonStyle(.plain)
          .padding(.horizontal, 10)
          .padding(.vertical, 6)
          .background(DesignTokens.bgSurface, in: RoundedRectangle(cornerRadius: DesignTokens.Radius.control, style: .continuous))
          .overlay(
            RoundedRectangle(cornerRadius: DesignTokens.Radius.control, style: .continuous)
              .strokeBorder(DesignTokens.borderStrong, lineWidth: 1)
          )
      }
    }
    .padding(.horizontal, DesignTokens.Spacing.md)
    .padding(.vertical, 10)
    .background(
      tone.background,
      in: RoundedRectangle(cornerRadius: DesignTokens.Radius.banner, style: .continuous)
    )
  }
}

/// Top 2pt linear progress overlay (DESIGN_SYSTEM.md §2.5: zero layout jitter while SWR refreshes).
public struct LedgerTopProgressBar: View {
  public let isActive: Bool
  @State private var phase: CGFloat = -0.4

  public init(isActive: Bool) {
    self.isActive = isActive
  }

  public var body: some View {
    GeometryReader { proxy in
      if isActive {
        ZStack(alignment: .leading) {
          Rectangle()
            .fill(DesignTokens.brandSoft)
          Rectangle()
            .fill(DesignTokens.brand)
            .frame(width: max(48, proxy.size.width * 0.35))
            .offset(x: phase * proxy.size.width)
            .onAppear {
              phase = -0.4
              withAnimation(.linear(duration: 1.1).repeatForever(autoreverses: false)) {
                phase = 1.05
              }
            }
        }
        .frame(height: 2)
        .clipped()
      }
    }
    .frame(height: 2)
    .allowsHitTesting(false)
  }
}

public struct LedgerPrimaryButtonStyle: ButtonStyle {
  public let isDestructive: Bool

  public init(isDestructive: Bool = false) {
    self.isDestructive = isDestructive
  }

  public func makeBody(configuration: Configuration) -> some View {
    configuration.label
      .font(LedgerFont.rowTitle)
      .foregroundStyle(DesignTokens.textOnFill)
      .padding(.horizontal, DesignTokens.Spacing.lg)
      .padding(.vertical, 10)
      .frame(minHeight: 40)
      .background(
        (isDestructive ? DesignTokens.dangerFill : DesignTokens.brandFill)
          .opacity(configuration.isPressed ? 0.85 : 1.0),
        in: RoundedRectangle(cornerRadius: DesignTokens.Radius.control, style: .continuous)
      )
  }
}

public struct LedgerSecondaryButtonStyle: ButtonStyle {
  public init() {}

  public func makeBody(configuration: Configuration) -> some View {
    configuration.label
      .font(LedgerFont.rowTitle)
      .foregroundStyle(DesignTokens.textPrimary)
      .padding(.horizontal, DesignTokens.Spacing.md)
      .padding(.vertical, 9)
      .frame(minHeight: 38)
      .background(
        DesignTokens.bgSurface.opacity(configuration.isPressed ? 0.75 : 1.0),
        in: RoundedRectangle(cornerRadius: DesignTokens.Radius.control, style: .continuous)
      )
      .overlay(
        RoundedRectangle(cornerRadius: DesignTokens.Radius.control, style: .continuous)
          .strokeBorder(DesignTokens.borderStrong, lineWidth: 1)
      )
  }
}

/// WCAG 2.2 SC 1.4.11 compliant text input border using `borderStrong`.
public struct LedgerInputFieldStyle: ViewModifier {
  public func body(content: Content) -> some View {
    content
      .padding(.horizontal, DesignTokens.Spacing.md)
      .padding(.vertical, 9)
      .background(
        DesignTokens.bgSurface,
        in: RoundedRectangle(cornerRadius: DesignTokens.Radius.control, style: .continuous)
      )
      .overlay(
        RoundedRectangle(cornerRadius: DesignTokens.Radius.control, style: .continuous)
          .strokeBorder(DesignTokens.borderStrong, lineWidth: 1)
      )
  }
}

public extension View {
  func ledgerInputFieldStyle() -> some View {
    modifier(LedgerInputFieldStyle())
  }
}

public struct LedgerSkeletonBlock: View {
  public let height: CGFloat
  @State private var pulse = false

  public init(height: CGFloat = 84) {
    self.height = height
  }

  public var body: some View {
    RoundedRectangle(cornerRadius: DesignTokens.Radius.card, style: .continuous)
      .fill(DesignTokens.bgSubtle)
      .frame(height: height)
      .opacity(pulse ? 0.45 : 0.85)
      .onAppear {
        withAnimation(.easeInOut(duration: 0.9).repeatForever(autoreverses: true)) {
          pulse = true
        }
      }
  }
}

public struct LedgerToastBanner: View {
  public let message: String

  public init(message: String) {
    self.message = message
  }

  public var body: some View {
    HStack(spacing: DesignTokens.Spacing.sm) {
      Image(systemName: "checkmark.circle.fill")
        .foregroundStyle(DesignTokens.success)
      Text(message)
        .font(LedgerFont.secondary.weight(.medium))
        .foregroundStyle(DesignTokens.textPrimary)
        .lineLimit(2)
    }
    .padding(.horizontal, DesignTokens.Spacing.lg)
    .padding(.vertical, 10)
    .background(
      DesignTokens.bgElevated,
      in: Capsule()
    )
    .overlay(
      Capsule()
        .strokeBorder(DesignTokens.borderStrong, lineWidth: 1)
    )
    .shadow(color: Color.black.opacity(0.14), radius: 12, x: 0, y: 6)
  }
}
