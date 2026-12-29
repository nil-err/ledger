import Charts
import SwiftUI

public struct SpendingChartsSection: View {
  public let summary: SpendingSummaryDTO
  public let dailyTrend: [DailySpendingPoint]
  public let selectedCategoryID: String?
  public let onSelectCategory: (String) -> Void

  @State private var expandedCategoryID: String?

  public init(
    summary: SpendingSummaryDTO,
    dailyTrend: [DailySpendingPoint],
    selectedCategoryID: String?,
    onSelectCategory: @escaping (String) -> Void
  ) {
    self.summary = summary
    self.dailyTrend = dailyTrend
    self.selectedCategoryID = selectedCategoryID
    self.onSelectCategory = onSelectCategory
  }

  public var body: some View {
    #if os(macOS)
    HStack(alignment: .top, spacing: DesignTokens.Spacing.lg) {
      categoryChartCard
      dailyTrendCard
    }
    #else
    VStack(spacing: DesignTokens.Spacing.md) {
      categoryChartCard
      dailyTrendCard
    }
    #endif
  }

  private struct CategoryChartRow: Identifiable {
    let id: String
    let name: String
    let netBaseCents: Int64
    let shareBps: Int
    let itemCount: Int
    let children: [CategoryChildSummaryDTO]
    let isOtherBucket: Bool
  }

  private var chartCategories: [CategoryChartRow] {
    let sorted = summary.byCategory.filter { $0.netBaseCents > 0 }
      .sorted { $0.netBaseCents > $1.netBaseCents }
    let topSix = sorted.prefix(6).map {
      CategoryChartRow(
        id: $0.categoryID,
        name: $0.categoryName,
        netBaseCents: $0.netBaseCents,
        shareBps: $0.shareBps,
        itemCount: $0.itemCount,
        children: $0.children,
        isOtherBucket: false
      )
    }
    let remainder = sorted.dropFirst(6)
    guard !remainder.isEmpty else { return Array(topSix) }
    let otherCents = remainder.reduce(Int64(0)) { $0 + $1.netBaseCents }
    let otherBps = remainder.reduce(0) { $0 + $1.shareBps }
    let otherCount = remainder.reduce(0) { $0 + $1.itemCount }
    return Array(topSix) + [
      CategoryChartRow(
        id: "__other__",
        name: "其余分类",
        netBaseCents: otherCents,
        shareBps: otherBps,
        itemCount: otherCount,
        children: [],
        isOtherBucket: true
      )
    ]
  }

  private var categoryChartCard: some View {
    LedgerCard {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.md) {
        HStack {
          Text("支出分类排行")
            .font(LedgerFont.sectionTitle)
            .foregroundStyle(DesignTokens.textPrimary)
          Spacer()
          if selectedCategoryID != nil {
            LedgerBadge("已筛选", tone: .brand)
          }
        }

        if chartCategories.isEmpty {
          Text("当前筛选条件下暂无分类支出。")
            .font(LedgerFont.secondary)
            .foregroundStyle(DesignTokens.textTertiary)
            .padding(.vertical, DesignTokens.Spacing.lg)
        } else {
          Chart(chartCategories) { row in
            BarMark(
              x: .value("金额(分)", row.netBaseCents),
              y: .value("分类", row.name)
            )
            .foregroundStyle(
              selectedCategoryID == row.id ? DesignTokens.brand : DesignTokens.brandFill.opacity(0.85)
            )
            .cornerRadius(4)
          }
          .chartXAxis(.hidden)
          .chartYAxis {
            AxisMarks { value in
              AxisValueLabel()
                .font(LedgerFont.secondary)
                .foregroundStyle(DesignTokens.textPrimary)
            }
          }
          .frame(height: CGFloat(max(120, chartCategories.count * 34)))

          VStack(spacing: DesignTokens.Spacing.xs) {
            ForEach(chartCategories) { row in
              VStack(alignment: .leading, spacing: 6) {
                Button {
                  guard !row.isOtherBucket else { return }
                  if expandedCategoryID == row.id {
                    expandedCategoryID = nil
                  } else if !row.children.isEmpty {
                    expandedCategoryID = row.id
                  }
                  onSelectCategory(row.id)
                } label: {
                  HStack(spacing: DesignTokens.Spacing.sm) {
                    Text(row.name)
                      .font(selectedCategoryID == row.id ? LedgerFont.rowTitle : LedgerFont.body)
                      .foregroundStyle(selectedCategoryID == row.id ? DesignTokens.brand : DesignTokens.textPrimary)
                    Text("\(row.itemCount) 笔")
                      .font(LedgerFont.monoMeta)
                      .foregroundStyle(DesignTokens.textTertiary)
                    Spacer()
                    Text(MoneyFormatter.formatShareBasisPoints(row.shareBps))
                      .font(LedgerFont.monoMeta)
                      .foregroundStyle(DesignTokens.textSecondary)
                      .frame(minWidth: 42, alignment: .trailing)
                    Text(MoneyFormatter.format(row.netBaseCents, currency: summary.baseCurrency))
                      .font(LedgerFont.rowAmount)
                      .foregroundStyle(DesignTokens.textPrimary)
                      .frame(minWidth: 88, alignment: .trailing)
                  }
                  .padding(.vertical, 4)
                  .contentShape(Rectangle())
                }
                .buttonStyle(.plain)

                if expandedCategoryID == row.id && !row.children.isEmpty {
                  ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: DesignTokens.Spacing.sm) {
                      ForEach(row.children) { child in
                        Button {
                          onSelectCategory(child.categoryID)
                        } label: {
                          HStack(spacing: 4) {
                            Text(child.categoryName)
                            Text(MoneyFormatter.format(child.netBaseCents, currency: summary.baseCurrency))
                              .monospacedDigit()
                          }
                          .font(LedgerFont.microBadge)
                          .foregroundStyle(
                            selectedCategoryID == child.categoryID ? DesignTokens.brand : DesignTokens.textSecondary
                          )
                          .padding(.horizontal, 10)
                          .padding(.vertical, 5)
                          .background(
                            selectedCategoryID == child.categoryID ? DesignTokens.brandSoft : DesignTokens.bgSubtle,
                            in: Capsule()
                          )
                        }
                        .buttonStyle(.plain)
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }

  private var dailyTrendCard: some View {
    LedgerCard {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.md) {
        HStack {
          Text("按日日常支出趋势")
            .font(LedgerFont.sectionTitle)
            .foregroundStyle(DesignTokens.textPrimary)
          Spacer()
          Text("不含固定资产")
            .font(LedgerFont.meta)
            .foregroundStyle(DesignTokens.textTertiary)
        }

        if dailyTrend.isEmpty {
          Text("当前区间暂无已加载的日常消费记录。")
            .font(LedgerFont.secondary)
            .foregroundStyle(DesignTokens.textTertiary)
            .padding(.vertical, DesignTokens.Spacing.lg)
        } else {
          Chart(dailyTrend) { point in
            BarMark(
              x: .value("日期", point.shortLabel),
              y: .value("日常支出(分)", point.dailyExpenseCents)
            )
            .foregroundStyle(DesignTokens.brandFill)
            .cornerRadius(4)
          }
          .chartYAxis {
            AxisMarks(position: .leading) { value in
              AxisGridLine(stroke: StrokeStyle(lineWidth: 0.5))
                .foregroundStyle(DesignTokens.borderSubtle)
              AxisValueLabel {
                if let cents = value.as(Int64.self) {
                  Text(MoneyFormatter.format(cents, currency: summary.baseCurrency))
                    .font(LedgerFont.monoMeta)
                    .foregroundStyle(DesignTokens.textTertiary)
                }
              }
            }
          }
          .chartXAxis {
            AxisMarks(values: .automatic(desiredCount: 6)) { _ in
              AxisValueLabel()
                .font(LedgerFont.monoMeta)
                .foregroundStyle(DesignTokens.textTertiary)
            }
          }
          .frame(height: 184)
        }
      }
    }
  }
}
