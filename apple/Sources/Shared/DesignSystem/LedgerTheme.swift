import SwiftUI

/// Product alias consuming the single source of truth `design-tokens/generated/DesignTokens.swift`
/// and `Colors.xcassets` (Soft Charcoal dark `#14161A/#1C1F25/#242830/#20242B`, Ledger deep blue dual-track
/// `#204D88/#74A8F0/#295E9E` + `#FFFFFF`, WCAG 2.2 calibrated `borderStrong` and `warningBadgeBg/Fg`).
public typealias LedgerTheme = DesignTokens

/// Dynamic Type typography scale with strict `.monospacedDigit()` on numeric roles.
public enum LedgerFont: Sendable {
  public static var heroAmount: Font {
    #if os(iOS)
    return .title.weight(.bold).monospacedDigit()
    #else
    return .system(size: 24, weight: .bold).monospacedDigit()
    #endif
  }

  public static var metricAmount: Font {
    #if os(iOS)
    return .title3.weight(.bold).monospacedDigit()
    #else
    return .system(size: 19, weight: .bold).monospacedDigit()
    #endif
  }

  public static var rowAmount: Font {
    #if os(iOS)
    return .callout.weight(.semibold).monospacedDigit()
    #else
    return .system(size: 14, weight: .semibold).monospacedDigit()
    #endif
  }

  public static var pageTitle: Font {
    #if os(iOS)
    return .title2.weight(.bold)
    #else
    return .system(size: 20, weight: .bold)
    #endif
  }

  public static var sectionTitle: Font {
    #if os(iOS)
    return .headline.weight(.semibold)
    #else
    return .system(size: 15, weight: .semibold)
    #endif
  }

  public static var rowTitle: Font {
    #if os(iOS)
    return .subheadline.weight(.semibold)
    #else
    return .system(size: 13.5, weight: .semibold)
    #endif
  }

  public static var body: Font {
    #if os(iOS)
    return .subheadline
    #else
    return .system(size: 13.5)
    #endif
  }

  public static var secondary: Font {
    #if os(iOS)
    return .footnote
    #else
    return .system(size: 12)
    #endif
  }

  public static var meta: Font {
    #if os(iOS)
    return .caption
    #else
    return .system(size: 11.5)
    #endif
  }

  public static var monoMeta: Font {
    #if os(iOS)
    return .caption.monospacedDigit()
    #else
    return .system(size: 11.5).monospacedDigit()
    #endif
  }

  public static var microBadge: Font {
    #if os(iOS)
    return .caption2.weight(.semibold)
    #else
    return .system(size: 10.5, weight: .semibold)
    #endif
  }

  public static var monoCode: Font {
    #if os(iOS)
    return .caption2.monospaced()
    #else
    return .system(size: 11).monospaced()
    #endif
  }
}
