export const syncRulesManifest = String.raw`{
  "rules": [
    {
      "api_protocol": 2,
      "rules_id": "80a2ad65f54a10d4523c526beb17968fcfc5b965a1f6c5bee8b49a929eb87dd1",
      "series": 1,
      "decision": "initial",
      "basis": "Baseline acceptance at 43ea111; unmarked production records remain readable but cannot be used as repair evidence."
    },
    {
      "api_protocol": 2,
      "rules_id": "60494e3742eb0b2142686c271044f08012de0d0477e81028a08d1cc9c6547ee4",
      "series": 1,
      "decision": "compatible",
      "basis": "F9 R-a1 adds signed marks and the repair grant. Legacy header signatures, record fold and checkpoint bodies keep their acceptance."
    },
    {
      "api_protocol": 2,
      "rules_id": "62b01ab03caf5acde93adc48b0206767d5a2d5d697467fd1e51d1f40302bb564",
      "series": 1,
      "decision": "compatible",
      "basis": "F9 R-a1 review allows interleaved same-series release marks during rollout. A diagnosis still covers the newest mark in the range. Legacy acceptance and shared fold decisions are unchanged."
    }
  ]
}
`;
