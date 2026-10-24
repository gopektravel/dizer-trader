cd C:\Users\jesse\OneDrive\Documenten\Paper Party
npx vitest run src/market-data/__tests__/HistoricalBarsRouting.test.ts 2>&1 > output.txt
findstr /i "FAIL\|passed\|ko" output.txt