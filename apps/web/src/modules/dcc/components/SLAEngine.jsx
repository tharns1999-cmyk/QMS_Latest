import { useEffect } from 'react';
import useStore from '../../../store/useStore';
import { isApiMode } from '../../../api/client';

const SLAEngine = () => {
  const { checkSLA } = useStore();

  useEffect(() => {
    if (isApiMode) return;
    // Run the SLA and Lifecycle engine every 5 seconds (mocking a background job)
    const interval = setInterval(() => {
      checkSLA();
    }, 5000);

    return () => clearInterval(interval);
  }, [checkSLA]);

  return null; // This component is invisible
};

export default SLAEngine;
